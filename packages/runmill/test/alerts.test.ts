/**
 * Alert channel factories, secret resolution, failed-run delivery, test
 * alerts, the activity API, and the alert group control routes.
 */
import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { AlertDelivery, AlertGroupRow } from "../src/alerts";
import { discord, email, formatAlertText, slack, webhook } from "../src/alerts";
import { alertCaptures } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const admin = { Authorization: "Bearer rm_test_key", "Content-Type": "application/json" };

const failedDelivery: AlertDelivery = {
  kind: "alert",
  env: "prod",
  event: {
    type: "run.failed",
    taskId: "send-receipt",
    runId: "run_1",
    error: { name: "StepError", message: "smtp 550" },
    at: 1_756_200_000_000,
  },
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function captureFetch() {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response("ok");
  }) as typeof fetch;
  return calls;
}

describe("runmill/alerts channels", () => {
  it("slack posts human text to the webhook resolved from a secret ref", async () => {
    const calls = captureFetch();
    const channel = slack({ webhookUrl: { secret: "SLACK_ALERTS_URL" } });
    await channel.send(failedDelivery, { vars: { SLACK_ALERTS_URL: "https://hooks.example/T1" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://hooks.example/T1");
    const body = JSON.parse(String(calls[0]!.init?.body)) as { text: string };
    expect(body.text).toContain("run failed: send-receipt");
    expect(body.text).toContain("StepError: smtp 550");

    // Resolve secret bindings before making a network request.
    await expect(channel.send(failedDelivery, { vars: {} })).rejects.toThrow(
      /"SLACK_ALERTS_URL" is not set/
    );
  });

  it("webhook posts the raw delivery; discord wraps content", async () => {
    const calls = captureFetch();
    await webhook({ url: "https://ops.example/hook", headers: { "X-Auth": "k" } }).send(
      failedDelivery,
      { vars: {} }
    );
    const sent = JSON.parse(String(calls[0]!.init?.body)) as AlertDelivery;
    expect(sent).toEqual(failedDelivery);
    expect(new Headers(calls[0]!.init?.headers).get("X-Auth")).toBe("k");

    await discord({ webhookUrl: "https://discord.example/wh" }).send(failedDelivery, { vars: {} });
    const dc = JSON.parse(String(calls[1]!.init?.body)) as { content: string };
    expect(dc.content).toBe(formatAlertText(failedDelivery));
  });

  it("formats queue depth and watchdog events readably", async () => {
    const depth = formatAlertText({
      kind: "alert",
      env: "prod",
      event: { type: "queue.depth", queue: "emails", depth: 512, threshold: 500, at: 0 },
    });
    expect(depth).toBe('[runmill:prod] queue "emails" has 512 pending run(s), at or above 500');

    const digest = formatAlertText({
      kind: "digest",
      env: "prod",
      count: 3,
      windowMs: 3_600_000,
      event: { type: "queue.depth", queue: "emails", depth: 900, threshold: 500, at: 0 },
    });
    expect(digest).toContain('queue "emails" crossed a depth of 500 3 more time(s) in the last 1h');

    const overdue = formatAlertText({
      kind: "alert",
      env: "prod",
      event: {
        type: "schedule.missed",
        scheduleId: "nightly",
        missedTicks: 1,
        lastMissedAt: 1_756_200_000_000,
        overdueMs: 2_700_000,
        at: 1_756_202_700_000,
      },
    });
    expect(overdue).toContain('schedule "nightly" missed 1 tick(s) and is 45m overdue');

    const gone = formatAlertText({
      kind: "alert",
      env: "prod",
      event: {
        type: "schedule.missed",
        scheduleId: "report::acme",
        missedTicks: 2,
        lastMissedAt: 1_756_200_000_000,
        reason: "payload-missing",
        at: 1_756_202_700_000,
      },
    });
    expect(gone).toContain('schedule "report::acme" fired nothing for 2 tick(s): its payload copy in R2 is gone.');
  });

  it("email builds MIME through the send_email binding", async () => {
    const sentRaw: string[] = [];
    const binding = {
      send: async (message: { from: string; to: string; raw?: unknown }) => {
        sentRaw.push(JSON.stringify({ from: message.from, to: message.to }));
      },
    };
    const channel = email({ to: ["oncall@example.com"], from: "alerts@myapp.com" });
    await channel.send(failedDelivery, { vars: { ALERT_EMAIL: binding } });
    expect(sentRaw).toHaveLength(1);
    expect(JSON.parse(sentRaw[0]!)).toEqual({ from: "alerts@myapp.com", to: "oncall@example.com" });

    // A missing email binding rejects the delivery.
    await expect(channel.send(failedDelivery, { vars: {} })).rejects.toThrow(
      /"ALERT_EMAIL" is not configured/
    );
  });
});

describe("alerts end-to-end", () => {
  it("a final run failure lands in the configured channel", async () => {
    const res = await SELF.fetch("https://app/admin/runmill/api/tasks/doomed/trigger", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ payload: { key: `alert-${crypto.randomUUID().slice(0, 8)}` } }),
    });
    expect(res.status).toBe(200);
    const { runId } = (await res.json()) as { runId: string };

    const deadline = Date.now() + 20_000;
    for (;;) {
      const hit = alertCaptures.find(
        (c) => c.delivery.event.type === "run.failed" && c.delivery.event.runId === runId
      );
      if (hit) {
        expect(hit.channel).toBe("ops");
        expect(hit.delivery.kind).toBe("alert");
        expect(hit.delivery.env).toBe("sdktest");
        const event = hit.delivery.event as Extract<AlertDelivery["event"], { type: "run.failed" }>;
        expect(event.taskId).toBe("doomed");
        expect(event.error.name).toBe("AbortRunError");
        break;
      }
      if (Date.now() > deadline) throw new Error("run.failed alert never arrived");
      await new Promise((r) => setTimeout(r, 40));
    }
  });

  it("the handler test-sends per channel and serves the activity log", async () => {
    const ok = await SELF.fetch("https://app/admin/runmill/api/alerts/test", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ channel: "ops" }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(alertCaptures.some((c) => c.delivery.kind === "test" && c.channel === "ops")).toBe(true);

    const bad = await SELF.fetch("https://app/admin/runmill/api/alerts/test", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ channel: "nope" }),
    });
    expect(bad.status).toBe(502);
    expect(((await bad.json()) as { error: string }).error).toContain("unknown alert channel");

    const activity = await SELF.fetch("https://app/admin/runmill/api/alerts/activity", {
      headers: admin,
    });
    expect(activity.status).toBe(200);
    const { activity: rows } = (await activity.json()) as {
      activity: Array<{ channel: string; status: string }>;
    };
    expect(rows[0]).toMatchObject({ channel: "nope", status: "failed" });
    expect(rows.some((r) => r.channel === "ops" && r.status === "sent")).toBe(true);

    // Both routes require admin authentication.
    for (const [url, init] of [
      ["https://app/admin/runmill/api/alerts/activity", undefined],
      [
        "https://app/admin/runmill/api/alerts/test",
        { method: "POST", body: JSON.stringify({ channel: "ops" }) },
      ],
    ] as const) {
      const denied = await SELF.fetch(url, init);
      expect(denied.status).toBe(401);
    }
  });

  it("lists alert groups and acknowledges or snoozes one", async () => {
    // The throttled rule opens a group when a run fails.
    await SELF.fetch("https://app/admin/runmill/api/tasks/doomed/trigger", {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ payload: { key: `group-${crypto.randomUUID().slice(0, 8)}` } }),
    });
    const listGroups = async (): Promise<AlertGroupRow[]> => {
      const res = await SELF.fetch("https://app/admin/runmill/api/alerts/groups", {
        headers: admin,
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { groups: AlertGroupRow[] }).groups;
    };

    const deadline = Date.now() + 20_000;
    let group: AlertGroupRow | undefined;
    for (;;) {
      group = (await listGroups()).find((g) => g.key.endsWith("doomed:AbortRunError"));
      if (group) break;
      if (Date.now() > deadline) throw new Error("no alert group opened for the failed run");
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(group.rule).toEqual({ on: "run.failed", channels: ["oncall"] });
    expect(group.lastEvent?.type).toBe("run.failed");

    // Group keys contain colons, so routes take them URL-encoded.
    const encoded = encodeURIComponent(group.key);
    const control = (action: string, body?: unknown) =>
      SELF.fetch(`https://app/admin/runmill/api/alerts/groups/${encoded}/${action}`, {
        method: "POST",
        headers: admin,
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    const acked = await control("ack");
    expect(acked.status).toBe(200);
    expect(((await acked.json()) as { group: AlertGroupRow }).group.acked).toBe(true);
    expect((await listGroups()).find((g) => g.key === group!.key)?.acked).toBe(true);

    for (const body of [{}, { for: "not-a-duration" }, { until: Date.now() - 1000 }]) {
      const bad = await control("snooze", body);
      expect(bad.status).toBe(400);
    }

    const snoozed = await control("snooze", { for: "2h" });
    expect(snoozed.status).toBe(200);
    const snoozedGroup = ((await snoozed.json()) as { group: AlertGroupRow }).group;
    expect(snoozedGroup.snoozedUntil).toBeGreaterThan(Date.now());

    const unknown = await SELF.fetch(
      "https://app/admin/runmill/api/alerts/groups/99%3Anope/ack",
      { method: "POST", headers: admin }
    );
    expect(unknown.status).toBe(404);

    // All three routes require the API key.
    for (const [url, init] of [
      ["https://app/admin/runmill/api/alerts/groups", undefined],
      [`https://app/admin/runmill/api/alerts/groups/${encoded}/ack`, { method: "POST" }],
      [`https://app/admin/runmill/api/alerts/groups/${encoded}/snooze`, { method: "POST" }],
    ] as const) {
      const denied = await SELF.fetch(url, init);
      expect(denied.status).toBe(401);
    }
  });
});
