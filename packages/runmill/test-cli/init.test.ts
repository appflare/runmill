/**
 * `runmill init` tests run under Bun because the CLI is a Node.js script.
 * These cases cover creating and merging config, repeated runs, and
 * preserving commented Wrangler files.
 */
import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN = join(import.meta.dir, "../bin/runmill.mjs");

function project(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "runmill-cli-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "scratch", private: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

function run(cwd: string, ...args: string[]): string {
  return execFileSync("node", [BIN, ...args], { cwd, encoding: "utf8" });
}

describe("runmill init", () => {
  it("creates wrangler.jsonc and scaffolds jobs in a fresh project", () => {
    const dir = project();
    const out = run(dir, "init");
    expect(out).toContain("created wrangler.jsonc");

    const config = JSON.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
    expect(config.compatibility_flags).toContain("nodejs_compat");
    expect(config.durable_objects.bindings).toEqual([{ name: "RUNMILL", class_name: "Runmill" }]);
    expect(config.migrations).toEqual([{ tag: "runmill-v1", new_sqlite_classes: ["Runmill"] }]);
    // Runs record which Worker version each pass ran on through this binding.
    expect(config.version_metadata).toEqual({ binding: "CF_VERSION_METADATA" });

    // Without src/, scaffold under jobs/.
    expect(existsSync(join(dir, "jobs/example.ts"))).toBe(true);
    expect(readFileSync(join(dir, "jobs/runmill.ts"), "utf8")).toContain("createRunmill");
  });

  it("creates a config Wrangler accepts: name, main, and compatibility date", () => {
    const dir = project({
      "package.json": JSON.stringify({ name: "@acme/My_App" }),
      "src/.keep": "",
    });
    run(dir, "init");
    const config = JSON.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
    expect(config.name).toBe("my-app");
    expect(config.main).toBe("src/worker.ts");
    expect(config.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("merges into an existing comment-free config and is idempotent", () => {
    const dir = project({
      "src/index.ts": "// entry",
      "wrangler.jsonc": JSON.stringify({
        name: "my-app",
        main: "src/index.ts",
        compatibility_date: "2025-01-01",
        compatibility_flags: ["global_fetch_strictly_public"],
      }),
    });
    run(dir, "init");
    const config = JSON.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
    // Existing fields survive; ours append.
    expect(config.main).toBe("src/index.ts");
    expect(config.compatibility_flags).toEqual(["global_fetch_strictly_public", "nodejs_compat"]);
    expect(config.durable_objects.bindings).toHaveLength(1);
    // With src/, scaffold under src/jobs/.
    expect(existsSync(join(dir, "src/jobs/example.ts"))).toBe(true);

    const again = run(dir, "init");
    expect(again).toContain("already has the RUNMILL binding");
    expect(again).toContain("already exists. Left it unchanged.");
    const after = JSON.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
    expect(after.durable_objects.bindings).toHaveLength(1);
    expect(after.migrations).toHaveLength(1);
    expect(after.version_metadata).toEqual({ binding: "CF_VERSION_METADATA" });
  });

  it("adds version metadata to a config that has everything else", () => {
    const dir = project({
      "wrangler.jsonc": JSON.stringify({
        name: "my-app",
        compatibility_flags: ["nodejs_compat"],
        durable_objects: { bindings: [{ name: "RUNMILL", class_name: "Runmill" }] },
        migrations: [{ tag: "runmill-v1", new_sqlite_classes: ["Runmill"] }],
      }),
    });
    const out = run(dir, "init");
    expect(out).toContain("updated wrangler.jsonc");
    const config = JSON.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
    expect(config.version_metadata).toEqual({ binding: "CF_VERSION_METADATA" });
  });

  it("leaves a version metadata binding under another name and says so", () => {
    const dir = project({
      "wrangler.jsonc": JSON.stringify({
        name: "my-app",
        compatibility_flags: ["nodejs_compat"],
        durable_objects: { bindings: [{ name: "RUNMILL", class_name: "Runmill" }] },
        migrations: [{ tag: "runmill-v1", new_sqlite_classes: ["Runmill"] }],
        version_metadata: { binding: "VERSION" },
      }),
    });
    const out = run(dir, "init");
    expect(out).toContain('binds version metadata as "VERSION"');
    expect(out).toContain('versionBinding: "VERSION"');
    const config = JSON.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
    expect(config.version_metadata).toEqual({ binding: "VERSION" });
  });

  it("preserves a commented config and writes a proposed file", () => {
    const original = `{\n  // deploy config\n  "name": "my-app"\n}\n`;
    const dir = project({ "wrangler.jsonc": original });
    const out = run(dir, "init");
    expect(out).toContain("contains comments");
    expect(readFileSync(join(dir, "wrangler.jsonc"), "utf8")).toBe(original);
    const suggested = JSON.parse(readFileSync(join(dir, "wrangler.runmill.jsonc"), "utf8"));
    expect(suggested.name).toBe("my-app");
    expect(suggested.durable_objects.bindings[0]?.name).toBe("RUNMILL");
  });

  it("rejects a directory without package.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "runmill-empty-"));
    expect(() => run(dir, "init")).toThrow(/no package\.json/);
  });
});
