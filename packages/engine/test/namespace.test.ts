/**
 * Where a Runmill class finds its namespace. The `#namespace()` path itself
 * needs `ctx.exports`, which this workerd predates; the end-to-end test runs
 * it under cf dev. This covers the decision it delegates to.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { findRunmillNamespace, missingNamespaceMessage } from "../src/namespace";

const ns = (env as unknown as Record<string, unknown>).RUNMILL;
const defaults = { binding: "RUNMILL", className: "Runmill" };

describe("findRunmillNamespace", () => {
  it("takes the env binding first", () => {
    expect(findRunmillNamespace({ RUNMILL: ns }, { Runmill: "other" }, defaults)).toBe(ns);
  });

  it("falls back to an exported namespace", () => {
    expect(findRunmillNamespace({}, { Runmill: ns }, defaults)).toBe(ns);
  });

  it("refuses an export that is a class without storage, not a namespace", () => {
    // ctx.exports holds a DurableObjectClass, truthy but with no idFromName,
    // for a class exported from the entry but not declared with storage.
    class Runmill {}
    expect(findRunmillNamespace({}, { Runmill }, defaults)).toBeUndefined();
  });

  it("does not fall back when a binding is named without a class", () => {
    expect(findRunmillNamespace({}, { Runmill: ns }, { binding: "OTHER", className: undefined })).toBeUndefined();
  });

  it("names the cf fix first and the Wrangler fix second", () => {
    const message = missingNamespaceMessage(defaults);
    expect(message).toMatch(/Under cf, declare the class in cloudflare\.config\.ts's worker\.exports through runmill\/cf/);
    expect(message.indexOf("Under cf")).toBeLessThan(message.indexOf("under Wrangler"));
    expect(message).toMatch(/bind the class as RUNMILL \(a durable_objects binding, and a migration/);
    expect(missingNamespaceMessage({ binding: "OTHER", className: undefined })).toMatch(/pass className/);
  });
});
