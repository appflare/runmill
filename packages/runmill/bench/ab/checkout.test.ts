import { describe, expect, test } from "bun:test";
import { bundleHash, bundleModulePaths, bundleProblems, checkBundles } from "./checkout";

// esbuild writes one `// path` comment per module, relative to the directory
// wrangler ran in; the run directory sits beside the base checkout.
const RUN = "/tmp/runmill-ab/abcd1234";
const BASE = `${RUN}/base-checkout`;
const CAND = "/home/dev/runmill";

const bundle = (paths: string[], body: string): string =>
  paths.map((p) => `// ${p}\nvar m = 1;`).join("\n") + `\n${body}\n`;

const baseBundle = bundle(["base-checkout/packages/engine/src/do/runmill.ts", "base-checkout/packages/runmill/src/worker.ts", "base-checkout/node_modules/superjson/dist/index.js"], "old()");
const candBundle = bundle(["../../../home/dev/runmill/packages/engine/src/do/runmill.ts", "../../../home/dev/runmill/packages/runmill/src/worker.ts"], "new()");

describe("bundle provenance", () => {
  test("module paths resolve against the wrangler working directory", () => {
    expect(bundleModulePaths(candBundle, RUN)).toContain("/home/dev/runmill/packages/engine/src/do/runmill.ts");
    expect(bundleModulePaths(baseBundle, RUN)).toContain(`${BASE}/packages/engine/src/do/runmill.ts`);
  });

  test("each bundle passes against its own tree", () => {
    expect(bundleProblems(baseBundle, RUN, BASE)).toEqual([]);
    expect(bundleProblems(candBundle, RUN, CAND)).toEqual([]);
  });

  test("a bundle carrying the other tree's engine fails", () => {
    expect(bundleProblems(candBundle, RUN, BASE)[0]).toMatch(/bundled from outside/);
    expect(bundleProblems(baseBundle, RUN, CAND)[0]).toMatch(/bundled from outside/);
  });

  test("a bundle with no engine modules fails", () => {
    expect(bundleProblems("// node_modules/x/index.js\nx()", RUN, BASE)).toEqual(["no engine modules found in the bundle"]);
  });

  test("identical code from two trees hashes the same", () => {
    const a = bundle(["a/packages/engine/src/x.ts"], "same()");
    const b = bundle(["b/packages/engine/src/x.ts"], "same()");
    expect(bundleHash(a)).toBe(bundleHash(b));
  });

  test("source that differs must produce bundles that differ", () => {
    const sameCode = bundle(["../../../home/dev/runmill/packages/engine/src/do/runmill.ts"], "old()");
    const sameBase = bundle(["base-checkout/packages/engine/src/do/runmill.ts"], "old()");
    const r = checkBundles({ base: { bundle: sameBase, cwd: RUN, root: BASE }, cand: { bundle: sameCode, cwd: RUN, root: CAND }, sourceDiffers: true });
    expect(r.problems).toContain("engine source differs between the refs but the two bundles are identical");
  });

  test("a clean pair passes; an A/A run warns", () => {
    const pair = { base: { bundle: baseBundle, cwd: RUN, root: BASE }, cand: { bundle: candBundle, cwd: RUN, root: CAND } };
    expect(checkBundles({ ...pair, sourceDiffers: true })).toEqual({ problems: [], warnings: [] });
    expect(checkBundles({ ...pair, sourceDiffers: false }).warnings[0]).toMatch(/A\/A/);
  });

  test("an expected marker must be in the candidate only", () => {
    const pair = { base: { bundle: baseBundle, cwd: RUN, root: BASE }, cand: { bundle: candBundle, cwd: RUN, root: CAND }, sourceDiffers: true };
    expect(checkBundles({ ...pair, expect: "new()" }).problems).toEqual([]);
    expect(checkBundles({ ...pair, expect: "missing()" }).problems[0]).toMatch(/lacks the expected marker/);
    expect(checkBundles({ ...pair, expect: "var m" }).problems[0]).toMatch(/base bundle already contains/);
  });
});
