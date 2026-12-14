import { describe, expect, test } from "bun:test";
import { CloudflareApi } from "./cloudflare";
import { fetchUsage, isComplete, minuteWindow, parseUsage, sideCost, USAGE_QUERY } from "./cost";

// Shaped like the GraphQL analytics response, two periodic groups and two
// invocation groups so the sums are exercised.
const RESPONSE = {
  viewer: {
    accounts: [
      {
        periodic: [
          { sum: { duration: 300, rowsRead: 400_000, rowsWritten: 150_000, cpuTime: 2_000_000, activeTime: 9_000_000 } },
          { sum: { duration: 100, rowsRead: 100_000, rowsWritten: 50_000, cpuTime: 1_000_000, activeTime: 1_000_000 } },
        ],
        invocations: [{ sum: { requests: 30_000 } }, { sum: { requests: 10_000 } }],
      },
    ],
  },
};

describe("cost from analytics", () => {
  test("sums every group", () => {
    expect(parseUsage(RESPONSE)).toEqual({
      rowsWritten: 200_000,
      rowsRead: 500_000,
      doRequests: 40_000,
      gbSeconds: 400,
      cpuTimeUs: 3_000_000,
      activeTimeUs: 10_000_000,
    });
  });

  test("prices at list and divides per run", () => {
    const c = sideCost(parseUsage(RESPONSE), 10_000);
    // 200k rows written at $1/M, 500k read at $0.001/M, 40k DO requests at
    // $0.15/M, 400 GB-s at $12.50/M, 12k estimated Worker requests at $0.30/M.
    expect(c.usd.rowsWritten).toBeCloseTo(0.2, 10);
    expect(c.usd.rowsRead).toBeCloseTo(0.0005, 10);
    expect(c.usd.doRequests).toBeCloseTo(0.006, 10);
    expect(c.usd.duration).toBeCloseTo(0.005, 10);
    expect(c.workerRequestsEstimated).toBe(12_000);
    expect(c.usd.workerRequests).toBeCloseTo(0.0036, 10);
    expect(c.usd.total).toBeCloseTo(0.2151, 10);
    expect(c.perRun.rowsWritten).toBe(20);
    expect(c.perRun.doRequests).toBe(4);
    expect(c.perRun.cpuMs).toBe(0.3);
    expect(c.perRun.gbSeconds).toBeCloseTo(0.04, 10);
    expect(c.perRun.usdPerMillion).toBeCloseTo(21.51, 6);
    expect(c.complete).toBe(true);
  });

  test("analytics that have not caught up are incomplete", () => {
    const u = parseUsage(RESPONSE);
    expect(isComplete(u, 40_000)).toBe(true);
    expect(isComplete(u, 40_001)).toBe(false);
    expect(isComplete({ ...u, gbSeconds: 0 }, 10)).toBe(false);
    expect(isComplete(parseUsage({}), 1)).toBe(false);
    expect(sideCost(parseUsage({ viewer: { accounts: [] } }), 5).complete).toBe(false);
  });

  test("the window is widened to whole minutes", () => {
    const start = Date.UTC(2026, 11, 14, 10, 0, 42, 500);
    const end = Date.UTC(2026, 11, 14, 10, 30, 1);
    expect(minuteWindow(start, end)).toEqual({ start: "2026-12-14T10:00:00Z", end: "2026-12-14T10:32:00Z" });
  });

  test("queries one namespace set with the account tag and window, and surfaces GraphQL errors", async () => {
    const seen: Array<{ url: string; body: { query: string; variables: Record<string, unknown> }; auth: string | null }> = [];
    const ok = async (url: string, init?: RequestInit): Promise<Response> => {
      seen.push({ url, body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("Authorization") });
      return Response.json({ data: RESPONSE, errors: null });
    };
    const api = new CloudflareApi({ accountId: "acct", apiToken: "tok" }, ok);
    const u = await fetchUsage(api, ["ns-base"], Date.UTC(2026, 0, 1, 0, 0, 0), Date.UTC(2026, 0, 1, 0, 10, 0));
    expect(u.doRequests).toBe(40_000);
    expect(seen[0]!.url).toBe("https://api.cloudflare.com/client/v4/graphql");
    expect(seen[0]!.auth).toBe("Bearer tok");
    expect(seen[0]!.body.query).toBe(USAGE_QUERY);
    expect(seen[0]!.body.variables).toEqual({ accountTag: "acct", ns: ["ns-base"], start: "2026-01-01T00:00:00Z", end: "2026-01-01T00:11:00Z" });

    const bad = async (): Promise<Response> => Response.json({ data: null, errors: [{ message: "not authorized for this account" }] });
    await expect(fetchUsage(new CloudflareApi({ accountId: "a", apiToken: "t" }, bad), ["n"], 0, 1)).rejects.toThrow(/not authorized/);
  });
});
