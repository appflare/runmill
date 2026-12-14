import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bearerRefusal, expiryRefusal } from "./app/guard";
import { fixtureConfig, probeConfig } from "./checkout";

const NOW = 1_800_000_000_000;

describe("fixture expiry guard", () => {
  test("serves before the expiry", () => {
    expect(expiryRefusal({ RUNMILL_AB_EXPIRES_AT: String(NOW + 1) }, NOW)).toBeUndefined();
  });

  test("refuses every request at and after the expiry", async () => {
    for (const now of [NOW, NOW + 1, NOW + 86_400_000]) {
      const r = expiryRefusal({ RUNMILL_AB_EXPIRES_AT: String(NOW) }, now);
      expect(r?.status).toBe(410);
      expect(await r!.json()).toMatchObject({ error: expect.stringContaining("expired") });
    }
  });

  test("fails closed without a readable expiry", () => {
    for (const env of [undefined, {}, { RUNMILL_AB_EXPIRES_AT: "" }, { RUNMILL_AB_EXPIRES_AT: "soon" }, { RUNMILL_AB_EXPIRES_AT: "1e20" }, { RUNMILL_AB_EXPIRES_AT: 5 }]) {
      expect(expiryRefusal(env, NOW)?.status).toBe(403);
    }
  });

  test("both Workers check the expiry before anything else", () => {
    for (const file of ["app/worker.ts", "probe-app/worker.ts"]) {
      const src = readFileSync(join(import.meta.dir, file), "utf8");
      const body = src.slice(src.indexOf("async fetch("));
      const guard = body.indexOf("expiryRefusal(");
      expect(guard).toBeGreaterThan(-1);
      for (const later of ["/bench/health", "/probe/health", "withRunmill(", "env.PROBE"]) {
        const at = body.indexOf(later);
        if (at !== -1) expect(guard).toBeLessThan(at);
      }
    }
  });

  test("generated configs carry the expiry and drop schedules, alerts and spill", () => {
    for (const make of [fixtureConfig, probeConfig]) {
      const c = make({ name: "runmill-ab-abcd1234-base", main: "/x/worker.ts", expiresAt: NOW });
      expect((c.vars as Record<string, string>).RUNMILL_AB_EXPIRES_AT).toBe(String(NOW));
      expect(c).not.toHaveProperty("triggers");
      expect(c).not.toHaveProperty("r2_buckets");
      expect(c.workers_dev).toBe(true);
    }
    const tasks = readFileSync(join(import.meta.dir, "app/tasks.ts"), "utf8");
    expect(tasks).not.toMatch(/schedule\(|alerts|spillTo|webhook/);
  });
});

describe("bearer guard", () => {
  const req = (auth?: string): Request => new Request("https://x/probe", auth ? { headers: { Authorization: auth } } : {});

  test("fails closed when no key is configured", () => {
    expect(bearerRefusal(req("Bearer x"), {})?.status).toBe(503);
  });

  test("refuses a wrong or missing key and accepts the right one", () => {
    const env = { RUNMILL_API_KEY: "k" };
    expect(bearerRefusal(req(), env)?.status).toBe(401);
    expect(bearerRefusal(req("Bearer nope"), env)?.status).toBe(401);
    expect(bearerRefusal(req("Bearer k"), env)).toBeUndefined();
  });
});
