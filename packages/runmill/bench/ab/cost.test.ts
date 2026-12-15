import { describe, expect, test } from "bun:test";
import { CloudflareApi } from "./cloudflare";
import { analyticsSettled, ANALYTICS_POLL_MS, ANALYTICS_SETTLE_MS, collectCosts, fetchUsage, minuteWindow, parseUsage, sideCost, sleepUnlessStopped, USAGE_QUERY, type SideUsage, type Usage } from "./cost";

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
  });

  test("never claims analytics are complete from one early read", () => {
    // The old test (requests >= accepted runs) passed with a fifth of a run's
    // requests in. Settled now needs two agreeing reads, both late.
    const u = parseUsage(RESPONSE);
    const end = 1_000_000;
    const late = end + ANALYTICS_SETTLE_MS;
    const both = (x: Usage): SideUsage => ({ base: x, cand: x });
    expect(analyticsSettled([{ atMs: late + 1, usage: both(u) }], end, ["base", "cand"])).toBe(false);
    expect(analyticsSettled([{ atMs: end + 1000, usage: both(u) }, { atMs: late, usage: both(u) }], end, ["base", "cand"])).toBe(false);
    expect(analyticsSettled([{ atMs: late, usage: both(u) }, { atMs: late + 60_000, usage: both({ ...u, rowsWritten: u.rowsWritten * 1.1 }) }], end, ["base", "cand"])).toBe(false);
    expect(analyticsSettled([{ atMs: late, usage: { base: u } }, { atMs: late + 60_000, usage: { base: u } }], end, ["base", "cand"])).toBe(false);
    expect(analyticsSettled([{ atMs: late, usage: both(u) }, { atMs: late + 60_000, usage: both(u) }], end, ["base", "cand"])).toBe(true);
  });

  test("two empty reads are not settled analytics", () => {
    // Seen on a real run: the DO datasets had nothing 8 minutes after the
    // window, the two zero reads agreed, and the report priced runs at $0.
    const zero: Usage = { rowsWritten: 0, rowsRead: 0, doRequests: 0, gbSeconds: 0, cpuTimeUs: 0 };
    const end = 1_000_000;
    const late = end + ANALYTICS_SETTLE_MS;
    const reads = [
      { atMs: late, usage: { base: zero, cand: zero } },
      { atMs: late + 60_000, usage: { base: zero, cand: zero } },
    ];
    expect(analyticsSettled(reads, end, ["base", "cand"])).toBe(false);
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

describe("collecting costs for the report", () => {
  const clock = (start: number) => {
    let t = start;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  };
  const u = parseUsage(RESPONSE);

  test("keeps reading until two late reads agree, then prices the last", async () => {
    const end = 0;
    const c = clock(end + 30_000);
    const growing = [0.2, 0.6, 0.9, 1, 1, 1];
    let i = 0;
    const costs = await collectCosts(
      { read: async () => { const f = growing[Math.min(i++, growing.length - 1)]!; const x = { ...u, rowsWritten: u.rowsWritten * f, doRequests: u.doRequests * f }; return { base: x, cand: x }; }, ...c, log: () => {} },
      { windowEndMs: end, waitMs: 20 * 60_000, accepted: { base: 10_000, cand: 10_000 }, sides: ["base", "cand"] }
    );
    expect(costs.settled).toBe(true);
    expect(costs.base?.usage.rowsWritten).toBe(u.rowsWritten);
    expect(c.now() - end).toBeGreaterThanOrEqual(ANALYTICS_SETTLE_MS + ANALYTICS_POLL_MS);
    expect(costs.note).toMatch(/^settled/);
  });

  test("stops waiting when the run is stopping, and prices what it read", async () => {
    // Analytics are read before teardown now, so a signal or the wall-time
    // ceiling must not be held up by the wait.
    const c = clock(10_000);
    let stopped = false;
    let reads = 0;
    const costs = await collectCosts(
      {
        read: async () => { reads += 1; stopped = true; return { base: u, cand: u }; },
        ...c,
        stopped: () => stopped,
        log: () => {},
      },
      { windowEndMs: 0, waitMs: 20 * 60_000, accepted: { base: 1, cand: 1 }, sides: ["base", "cand"] }
    );
    expect(reads).toBe(1);
    expect(c.now()).toBe(10_000);
    expect(costs.settled).toBe(false);
    expect(costs.base).toBeDefined();
  });

  test("a passing read error is retried: costs are read before teardown, so there is no later chance", async () => {
    const c = clock(ANALYTICS_SETTLE_MS);
    let n = 0;
    const costs = await collectCosts(
      { read: async () => { n += 1; if (n === 1) throw new Error("GraphQL analytics: 502"); return { base: u, cand: u }; }, ...c, log: () => {} },
      { windowEndMs: 0, waitMs: 20 * 60_000, accepted: { base: 1, cand: 1 }, sides: ["base", "cand"] }
    );
    expect(costs.settled).toBe(true);
    expect(costs.note).not.toMatch(/502/);
  });

  test("sleepUnlessStopped wakes early once stopped", async () => {
    let stopped = false;
    setTimeout(() => { stopped = true; }, 50);
    const t0 = Date.now();
    await sleepUnlessStopped(60_000, () => stopped);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  test("gives up at the wait limit and says the figures are possibly incomplete", async () => {
    const c = clock(10_000);
    let n = 0;
    const costs = await collectCosts(
      { read: async () => { n += 1; const x = { ...u, rowsWritten: n }; return { base: x, cand: x }; }, ...c, log: () => {} },
      { windowEndMs: 0, waitMs: 6 * 60_000, accepted: { base: 1, cand: 1 }, sides: ["base", "cand"] }
    );
    expect(costs.settled).toBe(false);
    expect(costs.note).toMatch(/^possibly incomplete/);
    expect(costs.base).toBeDefined();
  });

  test("an analytics failure keeps the last figures, unsettled", async () => {
    const c = clock(0);
    const costs = await collectCosts(
      { read: async () => { throw new Error("GraphQL analytics: not authorized"); }, ...c, log: () => {} },
      { windowEndMs: 0, waitMs: 60 * 60_000, accepted: { base: 1, cand: 1 }, sides: ["base", "cand"] }
    );
    expect(costs).toMatchObject({ settled: false });
    expect(costs.base).toBeUndefined();
    expect(costs.note).toMatch(/not authorized/);
  });
});
