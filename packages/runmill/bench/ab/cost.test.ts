import { describe, expect, test } from "bun:test";
import { CloudflareApi } from "./cloudflare";
import { analyticsSettled, ANALYTICS_POLL_MS, ANALYTICS_SETTLE_MS, collectCosts, fetchMeter, meterQuery, parseMeter, sideCost, type SideUsage, type Usage } from "./cost";

const BASE = "runmill-ab-abcd1234-base";
const CAND = "runmill-ab-abcd1234-cand";

// Shaped like an Analytics Engine SQL response: Float64 sums as numbers.
const RESPONSE = {
  meta: [],
  data: [
    { tag: BASE, doRequests: 40_000, rowsRead: 500_000, rowsWritten: 200_000, activeMs: 3_200_000, workerRequests: 12_000, points: "52000" },
    { tag: CAND, doRequests: 30_000, rowsRead: 100_000, rowsWritten: 150_000, activeMs: 1_600_000, workerRequests: 12_000, points: "42000" },
  ],
  rows: 2,
};
const u: Usage = parseMeter(RESPONSE)[BASE]!;

describe("cost from the fixture meter", () => {
  test("reads each tag's totals; active time becomes GB-s at 128 MB", () => {
    expect(parseMeter(RESPONSE)[BASE]).toEqual({ rowsWritten: 200_000, rowsRead: 500_000, doRequests: 40_000, workerRequests: 12_000, gbSeconds: 400, points: 52_000 });
    expect(parseMeter({ data: [{ tag: BASE, doRequests: "7", rowsRead: null }] })[BASE]).toMatchObject({ doRequests: 7, rowsRead: 0 });
    expect(() => parseMeter({ data: [{ tag: BASE, doRequests: "nan" }] })).toThrow(/not a number/);
  });

  test("prices at list and divides per run", () => {
    const c = sideCost(u, 10_000);
    // 200k rows written at $1/M, 500k read at $0.001/M, 40k DO requests at
    // $0.15/M, 400 GB-s at $12.50/M, 12k Worker requests at $0.30/M.
    expect(c.usd.rowsWritten).toBeCloseTo(0.2, 10);
    expect(c.usd.rowsRead).toBeCloseTo(0.0005, 10);
    expect(c.usd.doRequests).toBeCloseTo(0.006, 10);
    expect(c.usd.duration).toBeCloseTo(0.005, 10);
    expect(c.usd.workerRequests).toBeCloseTo(0.0036, 10);
    expect(c.usd.total).toBeCloseTo(0.2151, 10);
    expect(c.perRun.rowsWritten).toBe(20);
    expect(c.perRun.doRequests).toBe(4);
    expect(c.perRun.workerRequests).toBe(1.2);
    expect(c.perRun.gbSeconds).toBeCloseTo(0.04, 10);
    expect(c.perRun.usdPerMillion).toBeCloseTo(21.51, 6);
  });

  test("the query names only this run's two Workers and weights by the sample interval", () => {
    const q = meterQuery([BASE, CAND]);
    expect(q).toContain(`index1 IN ('${BASE}', '${CAND}')`);
    expect(q).toContain("FROM runmill_ab_meter");
    expect(q).toContain("SUM(_sample_interval * double3) AS rowsWritten");
    expect(() => meterQuery(["x'); DROP TABLE y; --"])).toThrow();
  });

  test("posts SQL to the account's Analytics Engine endpoint and maps tags to sides", async () => {
    const seen: Array<{ url: string; body: string; auth: string | null }> = [];
    const ok = async (url: string, init?: RequestInit): Promise<Response> => {
      seen.push({ url, body: String(init?.body), auth: new Headers(init?.headers).get("Authorization") });
      return Response.json(RESPONSE);
    };
    const usage = await fetchMeter(new CloudflareApi({ accountId: "acct", apiToken: "tok" }, ok), { base: BASE, cand: CAND });
    expect(usage.base?.doRequests).toBe(40_000);
    expect(usage.cand?.rowsWritten).toBe(150_000);
    expect(seen[0]!.url).toBe("https://api.cloudflare.com/client/v4/accounts/acct/analytics_engine/sql");
    expect(seen[0]!.auth).toBe("Bearer tok");
    expect(seen[0]!.body).toBe(meterQuery([BASE, CAND]));

    const missing = await fetchMeter(new CloudflareApi({ accountId: "a", apiToken: "t" }, async () => Response.json({ data: [] })), { base: BASE, cand: CAND });
    expect(missing).toEqual({});
    const bad = async (): Promise<Response> => new Response("not authorized", { status: 403 });
    await expect(fetchMeter(new CloudflareApi({ accountId: "a", apiToken: "t" }, bad), { base: BASE, cand: CAND })).rejects.toThrow(/403/);
  });

  test("never claims analytics are complete from one early read", () => {
    // The old test (requests >= accepted runs) passed with a fifth of a run's
    // requests in. Settled now needs two agreeing reads, both late.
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
    const zero: Usage = { rowsWritten: 0, rowsRead: 0, doRequests: 0, workerRequests: 0, gbSeconds: 0, points: 0 };
    const end = 1_000_000;
    const late = end + ANALYTICS_SETTLE_MS;
    const reads = [
      { atMs: late, usage: { base: zero, cand: zero } },
      { atMs: late + 60_000, usage: { base: zero, cand: zero } },
    ];
    expect(analyticsSettled(reads, end, ["base", "cand"])).toBe(false);
  });
});

describe("collecting costs for the report", () => {
  const clock = (start: number) => {
    let t = start;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  };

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

  test("a passing read error is retried", async () => {
    const c = clock(ANALYTICS_SETTLE_MS);
    let n = 0;
    const costs = await collectCosts(
      { read: async () => { n += 1; if (n === 1) throw new Error("GraphQL analytics: 502"); return { base: u, cand: u }; }, ...c, log: () => {} },
      { windowEndMs: 0, waitMs: 20 * 60_000, accepted: { base: 1, cand: 1 }, sides: ["base", "cand"] }
    );
    expect(costs.settled).toBe(true);
    expect(costs.note).not.toMatch(/502/);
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
