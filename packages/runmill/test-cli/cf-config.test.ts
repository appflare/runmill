/**
 * `runmill/cf`, the config fragments for a `cloudflare.config.ts`. The
 * expected values come from `cf`'s own builders, so a `cf` release that
 * changes what a builder returns fails here. `cf` evaluates the config in
 * Node.js, so one case also loads the helper there, with nothing of the
 * Workers runtime around it.
 */
import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { bindings, exports } from "cf/config";
import { runmill } from "../src/cf";

describe("runmill/cf", () => {
  it("returns what cf's builders return for the class and the variables Runmill reads", () => {
    expect(runmill()).toEqual({
      exports: { Runmill: exports.durableObject({ storage: "sqlite" }) },
      env: {
        CF_VERSION_METADATA: bindings.versionMetadata(),
        RUNMILL_API_KEY: bindings.secret(),
      },
    });
  });

  it("declares RUNMILL_SIGNING_KEY only with signingKey, since cf requires every declared secret", () => {
    expect(runmill({ signingKey: true }).env).toMatchObject({ RUNMILL_SIGNING_KEY: bindings.secret() });
    expect(Object.keys(runmill({ signingKey: false }).env)).not.toContain("RUNMILL_SIGNING_KEY");
  });

  it("declares no binding to the class: Runmill reaches it through ctx.exports", () => {
    expect(Object.keys(runmill().env)).not.toContain("RUNMILL");
  });

  it("sets RUNMILL_ENV only when environment is given", () => {
    expect(runmill({ environment: "development" }).env).toMatchObject({
      RUNMILL_ENV: bindings.text("development"),
    });
    expect(Object.keys(runmill({ environment: undefined }).env)).not.toContain("RUNMILL_ENV");
  });

  it("declares the three Access variables as text with access, as runmill access setup prints them", () => {
    const aud = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";
    const jobs = runmill({ access: { teamDomain: "acme", aud, roles: { admin: ["owner@example.com"] } } });
    expect(jobs.env).toMatchObject({
      RUNMILL_ACCESS_TEAM_DOMAIN: { type: "text", value: "acme" },
      RUNMILL_ACCESS_AUD: { type: "text", value: aud },
      RUNMILL_ACCESS_ROLES: { type: "text", value: '{"admin":["owner@example.com"]}' },
    });
    expect(runmill().env).not.toHaveProperty("RUNMILL_ACCESS_AUD");
    expect(() => runmill({ access: { teamDomain: "acme", aud: "", roles: {} } })).toThrow("aud");
  });

  it("loads in plain Node.js", () => {
    const source = join(import.meta.dir, "../src/cf.ts");
    const out = execFileSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `const { runmill } = await import(${JSON.stringify(source)}); console.log(JSON.stringify(runmill().exports));`,
      ],
      { encoding: "utf8" }
    );
    expect(JSON.parse(out)).toEqual({ Runmill: { type: "durable-object", storage: "sqlite" } });
  });
});
