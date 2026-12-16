/**
 * `runmill/cf`, the config fragments for a `cloudflare.config.ts`. `cf`
 * evaluates that file in Node.js, so the helper must load there with nothing
 * of the Workers runtime around it; Bun stands in for that here, and one case
 * loads it in Node itself.
 */
import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { runmill } from "../src/cf";

describe("runmill/cf", () => {
  it("returns the Durable Object export and the bindings Runmill reads", () => {
    expect(runmill({ worker: "my-app" })).toEqual({
      exports: { Runmill: { type: "durable-object", storage: "sqlite" } },
      env: {
        RUNMILL: { type: "durable-object", worker: "my-app", exportName: "Runmill" },
        CF_VERSION_METADATA: { type: "version-metadata" },
        RUNMILL_API_KEY: { type: "secret" },
      },
    });
  });

  it("names the binding, class, version binding, bucket and environment as asked", () => {
    const { exports, env } = runmill({
      worker: "my-app",
      binding: "JOBS",
      className: "JobsEngine",
      versionBinding: "VERSION",
      payloads: { binding: "RUNMILL_BUCKET", bucket: "my-app-runmill" },
      environment: "development",
    });
    expect(exports).toEqual({ JobsEngine: { type: "durable-object", storage: "sqlite" } });
    expect(env).toEqual({
      JOBS: { type: "durable-object", worker: "my-app", exportName: "JobsEngine" },
      VERSION: { type: "version-metadata" },
      RUNMILL_API_KEY: { type: "secret" },
      RUNMILL_BUCKET: { type: "r2", name: "my-app-runmill" },
      RUNMILL_ENV: { type: "text", value: "development" },
    });
  });

  it("leaves RUNMILL_ENV out when environment is undefined", () => {
    expect(Object.keys(runmill({ worker: "my-app", environment: undefined }).env)).not.toContain("RUNMILL_ENV");
  });

  it("refuses a missing worker name, a bad identifier, and two bindings under one name", () => {
    expect(() => runmill({ worker: "" })).toThrow("pass worker");
    expect(() => runmill({ worker: "my-app", binding: "my-binding" })).toThrow("not a valid identifier");
    expect(() => runmill({ worker: "my-app", versionBinding: "RUNMILL" })).toThrow("share a name");
    expect(() =>
      runmill({ worker: "my-app", payloads: { binding: "RUNMILL_API_KEY", bucket: "b" } })
    ).toThrow("share a name");
  });

  it("loads in plain Node.js", () => {
    const source = join(import.meta.dir, "../src/cf.ts");
    const out = execFileSync(
      "node",
      ["--input-type=module", "-e", `const { runmill } = await import(${JSON.stringify(source)}); console.log(JSON.stringify(runmill({ worker: "w" }).exports));`],
      { encoding: "utf8" }
    );
    expect(JSON.parse(out)).toEqual({ Runmill: { type: "durable-object", storage: "sqlite" } });
  });
});
