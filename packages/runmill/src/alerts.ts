/**
 * Alert channel factories for `createRunmill({ alerts })`.
 *
 *   import { slack, email } from "runmill/alerts";
 *   alerts: {
 *     channels: {
 *       ops:  slack({ webhookUrl: { secret: "SLACK_ALERTS_URL" } }),
 *       team: email({ to: ["oncall@example.com"] }),
 *     },
 *     rules: [
 *       { on: "run.failed",      channels: ["ops"], throttle: "1h" },
 *       { on: "schedule.missed", channels: ["ops", "team"] },
 *       { on: "queue.depth",     channels: ["ops"], queue: "emails", threshold: 500 },
 *       { on: "run.drifted",     channels: ["ops"], throttle: "1h" },
 *       { on: "task.missing",    channels: ["ops"], throttle: "1h" },
 *     ],
 *   }
 *
 * Custom channels implement `AlertChannel` with a `type` and `send` method.
 * The alert hub Durable Object calls `send`.
 */
import type { AlertChannel, AlertDelivery } from "@runmill/engine";

export type {
  AlertChannel,
  AlertDelivery,
  AlertEvent,
  AlertEventType,
  AlertGroupRow,
  AlertRule,
  AlertsConfig,
} from "@runmill/engine";

/**
 * A literal value or a Worker binding name that Runmill resolves when it
 * sends the alert. Use a binding reference to keep credentials out of source.
 */
export type SecretRef = string | { secret: string };

function resolveRef(ref: SecretRef, vars: Record<string, unknown>, what: string): string {
  if (typeof ref === "string") return ref;
  const value = vars[ref.secret];
  if (typeof value !== "string" || value === "") {
    throw new Error(`${what}: secret binding "${ref.secret}" is not set`);
  }
  return value;
}

function humanDuration(ms: number): string {
  if (ms >= 3_600_000) return `${Math.round(ms / 3_600_000)}h`;
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 1000)}s`;
}

/** Format an alert for Slack, Discord, and email channels. */
export function formatAlertText(delivery: AlertDelivery): string {
  const prefix = `[runmill:${delivery.env}]`;
  const e = delivery.event;
  switch (e.type) {
    case "run.failed": {
      if (delivery.kind === "digest") {
        const window = humanDuration(delivery.windowMs ?? 0);
        return (
          `${prefix} ${delivery.count} more "${e.taskId}" failure(s) in the last ${window} ` +
          `(latest: ${e.error.name}: ${e.error.message}, run ${e.runId})`
        );
      }
      return `${prefix} run failed: ${e.taskId}. ${e.error.name}: ${e.error.message} (run ${e.runId})`;
    }
    case "schedule.missed": {
      if (e.reason === "payload-missing") {
        return (
          `${prefix} schedule "${e.scheduleId}" fired nothing for ${e.missedTicks} tick(s): its payload copy in R2 is gone. ` +
          `Its ticks fire nothing until the schedule is updated with a payload. ` +
          `last missed ${new Date(e.lastMissedAt).toISOString()}`
        );
      }
      const overdue =
        e.overdueMs === undefined ? "" : ` and is ${humanDuration(e.overdueMs)} overdue`;
      return (
        `${prefix} schedule "${e.scheduleId}" missed ${e.missedTicks} tick(s)${overdue}. ` +
        `last missed ${new Date(e.lastMissedAt).toISOString()}`
      );
    }
    case "queue.depth": {
      if (delivery.kind === "digest") {
        const window = humanDuration(delivery.windowMs ?? 0);
        return (
          `${prefix} queue "${e.queue}" crossed a depth of ${e.threshold} ` +
          `${delivery.count} more time(s) in the last ${window} (latest depth: ${e.depth})`
        );
      }
      return `${prefix} queue "${e.queue}" has ${e.depth} pending run(s), at or above ${e.threshold}`;
    }
    case "run.drifted": {
      const what =
        e.kind === "missing"
          ? `no longer reaches ${e.stepIds.map((id) => `"${id}"`).join(", ")}`
          : `reaches ${e.stepIds.map((id) => `"${id}"`).join(", ")} in a different order`;
      // The engine names the version before the run's latest change up to
      // this pass, so the two match only when the run had seen one version.
      const versions =
        e.codeVersion !== undefined && e.previousCodeVersion !== undefined && e.codeVersion !== e.previousCodeVersion
          ? ` after the code changed from ${e.previousCodeVersion} to ${e.codeVersion}`
          : e.codeVersion !== undefined && e.codeVersion === e.previousCodeVersion
            ? ` on version ${e.codeVersion}, the only code this run had run on: look for a step id or branch that depends on time, randomness, or an outside read`
            : e.codeVersion !== undefined
              ? ` on version ${e.codeVersion}`
              : "";
      if (delivery.kind === "digest") {
        const window = humanDuration(delivery.windowMs ?? 0);
        return (
          `${prefix} ${delivery.count} more "${e.taskId}" run(s) drifted (${e.kind}) in the last ${window} ` +
          `(latest: run ${e.runId})`
        );
      }
      return `${prefix} replay drift: "${e.taskId}" ${what}${versions}. Pass ${e.pass} of run ${e.runId}.`;
    }
    case "task.missing": {
      if (delivery.kind === "digest") {
        const window = humanDuration(delivery.windowMs ?? 0);
        return (
          `${prefix} "${e.taskId}" went missing on ${delivery.count} more queue shard(s) in the last ${window} ` +
          `(latest: queue "${e.queue}")`
        );
      }
      return (
        `${prefix} runs of "${e.taskId}" on queue "${e.queue}" are parked as pending-version: ` +
        `nothing deployed serves the task. They resume when a deploy or an app serves it again.`
      );
    }
    case "engine.fault": {
      if (delivery.kind === "digest") {
        const window = humanDuration(delivery.windowMs ?? 0);
        return (
          `${prefix} the engine corrected ${delivery.count} more ${e.kind} fault(s) on queue "${e.queue}" ` +
          `in the last ${window} (latest: ${e.detail})`
        );
      }
      return (
        `${prefix} engine fault on queue "${e.queue}" (${e.kind}), corrected: ${e.detail}. ` +
        `This should never happen; please report it.`
      );
    }
    case "auth.key-created": {
      if (delivery.kind === "digest") {
        const window = humanDuration(delivery.windowMs ?? 0);
        return `${prefix} ${delivery.count} more API key(s) created in the last ${window} (latest: "${e.name}", ${e.keyId})`;
      }
      const by = e.createdBy === undefined ? "" : ` by ${e.createdBy}`;
      return `${prefix} API key "${e.name}" (${e.keyId}, ${e.role}) created${by}.`;
    }
    case "audit.full":
      return (
        `${prefix} the audit log holds ${e.entries} entries, its cap of ${e.cap}. ` +
        `New entries go to the Worker's log until older ones age out; raise auth.audit.maxEntries or lower auth.audit.retention.`
      );
    case "test":
      return `${prefix} test alert. Delivery succeeded.`;
  }
}

async function postJson(url: string, body: unknown, headers?: Record<string, string>): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`webhook responded ${res.status}`);
}

/** Slack incoming webhook. */
export function slack(opts: { webhookUrl: SecretRef }): AlertChannel {
  return {
    type: "slack",
    async send(delivery, { vars }) {
      const url = resolveRef(opts.webhookUrl, vars, "slack channel");
      await postJson(url, { text: formatAlertText(delivery) });
    },
  };
}

/** Discord webhook. */
export function discord(opts: { webhookUrl: SecretRef }): AlertChannel {
  return {
    type: "discord",
    async send(delivery, { vars }) {
      const url = resolveRef(opts.webhookUrl, vars, "discord channel");
      await postJson(url, { content: formatAlertText(delivery) });
    },
  };
}

/** Send the complete `AlertDelivery` value as JSON in a POST request. */
export function webhook(opts: { url: SecretRef; headers?: Record<string, string> }): AlertChannel {
  return {
    type: "webhook",
    async send(delivery, { vars }) {
      const url = resolveRef(opts.url, vars, "webhook channel");
      await postJson(url, delivery, opts.headers);
    },
  };
}

/**
 * Send through a Cloudflare Email Service Workers binding. `from` must use a
 * domain the binding permits. Pass it here or set `RUNMILL_ALERT_FROM`.
 */
export function email(opts: {
  to: string[];
  from?: string;
  /** send_email binding name (default "ALERT_EMAIL"). */
  binding?: string;
  subjectPrefix?: string;
}): AlertChannel {
  return {
    type: "email",
    async send(delivery, { vars }) {
      const bindingName = opts.binding ?? "ALERT_EMAIL";
      const sender = vars[bindingName] as { send(message: unknown): Promise<void> } | undefined;
      if (!sender || typeof sender.send !== "function") {
        throw new Error(`email channel: send_email binding "${bindingName}" is not configured`);
      }
      const from =
        opts.from ?? (typeof vars.RUNMILL_ALERT_FROM === "string" ? vars.RUNMILL_ALERT_FROM : undefined);
      if (!from) {
        throw new Error(`email channel: pass from: or set the RUNMILL_ALERT_FROM var`);
      }
      const text = formatAlertText(delivery);
      const subject = `${opts.subjectPrefix ?? "[runmill]"} ${delivery.event.type}${
        delivery.kind === "digest" ? " digest" : ""
      }`;
      const { EmailMessage } = await import("cloudflare:email");
      for (const to of opts.to) {
        const raw = [
          `From: ${from}`,
          `To: ${to}`,
          `Subject: ${subject}`,
          `Message-ID: <${crypto.randomUUID()}@runmill>`,
          `Date: ${new Date().toUTCString()}`,
          `MIME-Version: 1.0`,
          `Content-Type: text/plain; charset=utf-8`,
          ``,
          text,
        ].join("\r\n");
        await sender.send(new EmailMessage(from, to, raw));
      }
    },
  };
}
