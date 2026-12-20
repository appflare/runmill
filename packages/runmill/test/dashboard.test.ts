/**
 * Embedded dashboard routing and its listing APIs. Client routes fall back
 * to the SPA entry point. Task, schedule, and alert-channel APIs require
 * admin authentication.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DASHBOARD_ASSETS, DASHBOARD_BUILD } from "../src/dashboard/assets.gen";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const admin = { Authorization: "Bearer rm_test_key" };

describe("dashboard serving", () => {
  it("serves index.html at the mount path with the mount and absolute asset paths", async () => {
    for (const path of ["/admin/runmill", "/admin/runmill/", "/admin/runmill/runs/some-run-id"]) {
      const res = await SELF.fetch(`https://app${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain('<meta name="runmill-base" content="/admin/runmill/">');
      expect(html).toContain(`src="/admin/runmill/assets/index.js?v=${DASHBOARD_BUILD}"`);
      expect(html).toContain(`href="/admin/runmill/assets/index.css?v=${DASHBOARD_BUILD}"`);
      expect(html).not.toMatch(/(src|href)="\.\//);
      expect(html).toContain("Runmill");
    }
  });

  it("SPA-fallbacks client routes, never /api paths", async () => {
    const page = await SELF.fetch("https://app/admin/runmill/runs/some-run-id");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Runmill");

    const api = await SELF.fetch("https://app/admin/runmill/api/definitely-not-a-route", {
      headers: admin,
    });
    expect(api.status).toBe(404);
    expect(((await api.json()) as { error: string }).error).toBe("not found");
  });
});

describe("security headers", () => {
  const COMMON = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex",
  };
  const expectCommon = (res: Response) => {
    for (const [name, value] of Object.entries(COMMON)) expect(res.headers.get(name)).toBe(value);
  };

  it("gives the dashboard HTML a strict CSP with a fresh style nonce", async () => {
    const first = await SELF.fetch("https://app/admin/runmill/");
    expectCommon(first);
    const csp = first.headers.get("Content-Security-Policy")!;
    const nonce = /<meta name="runmill-nonce" content="([^"]+)">/.exec(await first.text())?.[1];
    expect(nonce).toBeDefined();
    expect(csp).toBe(
      "default-src 'self'; script-src 'self'; " +
        `style-src 'self' 'nonce-${nonce}'; connect-src 'self'; img-src 'self'; ` +
        "font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; " +
        "frame-ancestors 'none'"
    );
    const second = await SELF.fetch("https://app/admin/runmill/");
    expect(second.headers.get("Content-Security-Policy")).not.toBe(csp);
  });

  it("leaves no inline script or style in the built index.html", () => {
    // script-src 'self' and style-src without 'unsafe-inline' allow neither.
    const html = DASHBOARD_ASSETS["index.html"]!.text!;
    expect(html).not.toMatch(/<style/i);
    for (const tag of html.match(/<script[^>]*>/gi) ?? []) expect(tag).toMatch(/\ssrc=/);
  });

  it("sends the headers and a deny-all CSP on assets and API responses", async () => {
    const asset = await SELF.fetch(`https://app/admin/runmill/assets/index.js?v=${DASHBOARD_BUILD}`);
    expect(asset.status).toBe(200);
    expectCommon(asset);
    expect(asset.headers.get("Content-Security-Policy")).toBe("default-src 'none'; frame-ancestors 'none'");

    for (const headers of [admin, {}]) {
      const res = await SELF.fetch("https://app/admin/runmill/api/tasks", { headers });
      expectCommon(res);
      expect(res.headers.get("Content-Security-Policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'"
      );
    }
  });

  it("sends them on responses forwarded from a Durable Object, and never on a 101", async () => {
    const refused = await SELF.fetch("https://app/admin/runmill/api/tags/csp-check/stream", {
      headers: admin,
    });
    expect(refused.status).not.toBe(101);
    expectCommon(refused);

    const res = await SELF.fetch("https://app/admin/runmill/api/tags/csp-check/stream", {
      headers: { ...admin, Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    for (const name of [...Object.keys(COMMON), "Content-Security-Policy"]) {
      expect(res.headers.get(name)).toBeNull();
    }
    res.webSocket!.accept();
    res.webSocket!.close();
  });
});

describe("dashboard listing APIs", () => {
  it("lists the registry with task/schedule kinds and schema presence", async () => {
    const res = await SELF.fetch("https://app/admin/runmill/api/tasks", { headers: admin });
    expect(res.status).toBe(200);
    const { tasks } = (await res.json()) as {
      tasks: Array<{ id: string; queue: string; kind: string; hasSchema: boolean }>;
    };
    const receipt = tasks.find((t) => t.id === "send-receipt");
    expect(receipt).toMatchObject({ queue: "emails", kind: "task" });
    const heartbeat = tasks.find((t) => t.id === "heartbeat");
    expect(heartbeat).toMatchObject({ kind: "schedule" });

    // The registry knows which tasks validate their payload, so the caller
    // does not have to discover it from a 400.
    expect(tasks.find((t) => t.id === "signup")?.hasSchema).toBe(true);
    expect(receipt?.hasSchema).toBe(false);
    expect(tasks.every((t) => typeof t.hasSchema === "boolean")).toBe(true);
  });

  it("lists schedules with their cadence; gated ones stay inactive", async () => {
    const res = await SELF.fetch("https://app/admin/runmill/api/schedules", { headers: admin });
    expect(res.status).toBe(200);
    const { schedules } = (await res.json()) as {
      schedules: Array<{ id: string; cron?: string; everyMs?: number; active: boolean }>;
    };
    // Another test file may reconcile the shared environment first, which
    // arms heartbeat. Assert only its cadence, which does not depend on
    // reconciliation order.
    const heartbeat = schedules.find((s) => s.id === "heartbeat");
    expect(heartbeat).toMatchObject({ everyMs: 15 * 60_000 });
    // The production-gated schedule reports inactive here whether or not a
    // reconcile ran, because this environment is not production.
    const nightly = schedules.find((s) => s.id === "nightly-cleanup");
    expect(nightly).toMatchObject({ cron: "0 3 * * *", active: false });
  });

  it("lists alert channels without secrets; all three APIs are admin-only", async () => {
    const res = await SELF.fetch("https://app/admin/runmill/api/alerts/channels", {
      headers: admin,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      channels: [
        { name: "ops", type: "capture" },
        { name: "oncall", type: "capture" },
      ],
    });

    for (const path of ["/api/tasks", "/api/schedules", "/api/alerts/channels"]) {
      const denied = await SELF.fetch(`https://app/admin/runmill${path}`);
      expect(denied.status).toBe(401);
    }
  });
});
