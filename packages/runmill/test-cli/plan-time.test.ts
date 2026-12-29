/**
 * What an Alchemy host loads at plan time, under plain Bun, where
 * `cloudflare:workers` does not exist: the Worker's construction builds the
 * engine's settings there too (#96). Only `runmill/worker`, `runmill/test`
 * and `runmill/effect/test` need workerd; `scripts/build-npm.ts` checks the
 * same of the built package under Node.
 */
import { describe, expect, it } from "bun:test";

describe("entries that load at plan time", () => {
  it.each(["index", "alchemy", "effect/index", "cf", "client/index"])("src/%s loads without workerd", async (entry) => {
    await expect(import(`../src/${entry}.ts`)).resolves.toBeDefined();
  });

  it("runmill exports cloudflareAccess() and the jwt settings it returns", async () => {
    const runmill = await import("../src/index");
    const config = runmill.cloudflareAccess({ teamDomain: "acme", aud: "a".repeat(64), role: () => "viewer" });
    expect(config.issuer).toBe("https://acme.cloudflareaccess.com");
    expect(() => runmill.cloudflareAccess({ teamDomain: "", aud: "x", role: () => null })).toThrow(runmill.JwtConfigError);
  });
});
