import type { RunId } from "./id";
import type { DurationInput } from "./duration";
import { EngineError } from "./errors";
import type { ReplayDriftKind } from "./replay/types";
import type { Role } from "./redact";

/**
 * The engine emits alert events, groups or throttles them, and records each
 * delivery attempt. Alert channels are `{ send }` objects created by the SDK.
 * The alert Durable Object calls those channels directly.
 */
export type AlertEventType =
  | "run.failed"
  | "schedule.missed"
  | "queue.depth"
  | "run.drifted"
  | "task.missing"
  | "engine.fault"
  | "auth.key-created"
  | "audit.full";

export type AlertEvent =
  | {
      type: "run.failed";
      taskId: string;
      runId: RunId;
      queue?: string;
      /** The final error after the run exhausts its retries. */
      error: { name: string; message: string };
      at: number;
    }
  | {
      type: "schedule.missed";
      scheduleId: string;
      taskId?: string;
      /** Schedule ticks that expired before the engine ran them. */
      missedTicks: number;
      /** The most recent tick that was missed. */
      lastMissedAt: number;
      /** Time past the tick, set when the alert hub's watchdog found it. */
      overdueMs?: number;
      /**
       * Why the ticks fired nothing, when the schedule knows. `payload-missing`:
       * the schedule's payload copy in R2 is gone, and every tick fires nothing
       * until the schedule is updated with a payload. Reported once per lost
       * copy.
       */
      reason?: "payload-missing";
      at: number;
    }
  | {
      type: "queue.depth";
      /** Queue name without a shard suffix. */
      queue: string;
      /** Pending items in the shard that crossed the threshold. */
      depth: number;
      /** Depth this shard had to reach. Shards divide the rule's threshold. */
      threshold: number;
      at: number;
    }
  | {
      type: "run.drifted";
      taskId: string;
      runId: RunId;
      /** What the pass saw. See `ReplayDriftKind`. */
      kind: ReplayDriftKind;
      /** Step ids involved, capped like the run's own record. */
      stepIds: string[];
      /** Replay pass that first saw it. */
      pass: number;
      /** Code version id that pass ran on, when it reported one. */
      codeVersion?: string;
      /**
       * Code version id the run ran on before its latest version change up
       * to that pass, when known. Equal to `codeVersion` when the run had
       * seen only that version.
       */
      previousCodeVersion?: string;
      at: number;
    }
  | {
      type: "task.missing";
      /** Task whose runs park because nothing deployed serves it. */
      taskId: string;
      /** Queue the runs park on, without a shard suffix. */
      queue: string;
      /** The run whose park marked the task on that queue shard. */
      runId: RunId;
      at: number;
    }
  | {
      /**
       * The engine found its own state inconsistent and put it right. It is
       * never expected: each occurrence means an engine bug, worth reporting.
       */
      type: "engine.fault";
      /** What was wrong. `queue.lane-record`: a queue shard's lane record. */
      kind: "queue.lane-record";
      /** Queue name without a shard suffix. */
      queue: string;
      /** What was found and what it was corrected to. */
      detail: string;
      at: number;
    }
  | {
      /**
       * Someone created an API key (`POST /api/keys`, `runmill keys
       * create`). Off unless a rule names it, so a team can route new keys
       * to a channel it watches.
       */
      type: "auth.key-created";
      /** The key's public id (`k_…`). Never the key itself. */
      keyId: string;
      name: string;
      role: Role;
      /** Who created it: a name, else a principal id. */
      createdBy?: string;
      at: number;
    }
  | {
      /**
       * The audit log holds its cap (`audit.maxEntries`) and refuses new
       * entries, which go to the Worker's log instead. Nothing is evicted.
       * Raised once each time the log fills.
       */
      type: "audit.full";
      /** Entries the log holds. */
      entries: number;
      /** The cap it reached. */
      cap: number;
      at: number;
    }
  | { type: "test"; at: number };

export interface AlertDelivery {
  /**
   * `"alert"` is the first occurrence in a throttle window, or any occurrence
   * for a rule without throttling. `"digest"` combines suppressed occurrences
   * when the window closes. `"test"` is a dashboard test delivery.
   */
  kind: "alert" | "digest" | "test";
  env: string;
  /** The triggering event. Digests contain the latest suppressed occurrence. */
  event: AlertEvent;
  /** Number of suppressed occurrences in a digest. */
  count?: number;
  /** Duration covered by a digest. */
  windowMs?: number;
}

export interface AlertChannel {
  /** Channel type recorded in the activity log, such as `"slack"` or `"email"`. */
  type: string;
  send(delivery: AlertDelivery, ctx: { vars: Record<string, unknown> }): Promise<void>;
}

export interface AlertRule {
  on: AlertEventType;
  /** Keys in `AlertsConfig.channels`. */
  channels: string[];
  /**
   * Grouping window for a task id and error fingerprint. The first occurrence
   * sends an alert immediately. Later occurrences are combined into one digest
   * when the window closes. Omit this field to send every occurrence.
   * `run.drifted` groups by task id and drift kind instead, and
   * `task.missing` by task id.
   *
   * `queue.depth` ignores this field: it fires on the crossing itself and
   * stays quiet until the depth falls back below the threshold.
   */
  throttle?: DurationInput;
  /** `queue.depth` only. Queue to watch. Omit to watch every queue. */
  queue?: string;
  /**
   * `queue.depth` only, and required there. Pending items that fire the rule.
   * A queue with `shards: N` applies `ceil(threshold / N)` to each shard and
   * alerts per shard, because a shard only sees its own items.
   */
  threshold?: number;
}

export interface AlertsConfig {
  channels: Record<string, AlertChannel>;
  rules: AlertRule[];
}

/** The outcome of one delivery attempt, stored in the alert activity log. */
export interface AlertActivityRow {
  seq: number;
  at: number;
  kind: AlertDelivery["kind"];
  eventType: AlertEvent["type"];
  channel: string;
  /** `"gave-up"` marks the last attempt of a delivery that never succeeded. */
  status: "sent" | "failed" | "gave-up";
  detail?: string;
}

/** One alert group as the hub stores it, for dashboards and control routes. */
export interface AlertGroupRow {
  /** `<rule index>:<event group key>`. Contains colons, so encode it in URLs. */
  key: string;
  /** Rule that owns the group, absent when the deployment dropped that rule. */
  rule?: { on: AlertEventType; channels: string[] };
  windowStart: number;
  /** When the window closes and a digest may go out. */
  digestAt: number;
  /** Occurrences held back since the window opened. */
  suppressed: number;
  acked: boolean;
  snoozedUntil?: number;
  /** Latest occurrence. Absent on a group created by an ack or snooze alone. */
  lastEvent?: AlertEvent;
}

/** Return the stable grouping key used to throttle an alert event. */
export function alertGroupKey(event: AlertEvent): string {
  switch (event.type) {
    case "run.failed":
      return `${event.taskId}:${event.error.name}`;
    case "schedule.missed":
      return event.scheduleId;
    case "queue.depth":
      return `queue.depth:${event.queue}`;
    // One deploy that removes a step drifts every parked run of that task at
    // once, as each one wakes. Grouping by task and kind is what lets a
    // throttle turn that into one alert and one digest.
    case "run.drifted":
      return `${event.taskId}:${event.kind}`;
    // Each queue shard that holds runs of the task says so once, and a task
    // on a sharded queue, or on several queues, would otherwise alert once
    // per shard.
    case "task.missing":
      return `task.missing:${event.taskId}`;
    case "engine.fault":
      return `engine.fault:${event.kind}:${event.queue}`;
    // Each key is its own occurrence: a throttle that folded two keys into
    // one digest would hide the second.
    case "auth.key-created":
      return `auth.key-created:${event.keyId}`;
    case "audit.full":
      return "audit.full";
    case "test":
      return "test";
  }
}

/**
 * The identity of one occurrence, for an event its sender can send twice.
 *
 * A run emits `run.failed` from its terminal duty list, which is at least
 * once: two drives of the list can overlap (a queue lease that expires while
 * the run is failing sends a `resume`, and a terminal run answers one by
 * driving its duties), and an alert call whose reply is lost is sent again.
 * The hub drops a repeat of a key it has already taken. Other events are
 * paced or grouped where they are raised and carry no key.
 */
export function alertOccurrenceKey(event: AlertEvent): string | undefined {
  return event.type === "run.failed" ? `run.failed:${event.runId}` : undefined;
}

/** Reject rule shapes the engine cannot act on. Runs when the engine is built. */
export function validateAlertRules(rules: AlertRule[]): void {
  for (const rule of rules) {
    if (rule.on !== "queue.depth") continue;
    const threshold = rule.threshold;
    if (threshold === undefined || !Number.isInteger(threshold) || threshold < 1) {
      throw new EngineError(
        `queue.depth alert rule needs a whole threshold of at least 1 (got ${threshold})`
      );
    }
  }
}
