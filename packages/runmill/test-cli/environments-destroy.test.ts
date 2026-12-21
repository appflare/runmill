/**
 * The body `runmill environments destroy` sends. A pure function, so these
 * cases need no server.
 */
import { describe, expect, it } from "bun:test";
// @ts-expect-error the CLI ships plain ESM without type declarations
import { destroyBody } from "../bin/environments-destroy.mjs";

describe("runmill environments destroy", () => {
  it("sends the confirm echo, the window and --full", () => {
    expect(destroyBody("feature-x", { confirm: "feature-x" })).toEqual({ confirm: "feature-x" });
    expect(destroyBody("feature-x", { confirm: "feature-x", since: "30d", full: true })).toEqual({
      confirm: "feature-x",
      since: "30d",
      full: true,
    });
    expect(destroyBody("prod", { confirm: "prod", "i-know-this-is-production": true })).toEqual({
      confirm: "prod",
      iKnowThisIsProduction: true,
    });
  });

  it("does not fill the confirm echo in from the name", () => {
    expect(() => destroyBody("feature-x", {})).toThrow("--confirm feature-x is required");
    expect(() => destroyBody("feature-x", { confirm: true })).toThrow("--confirm feature-x is required");
  });

  it("refuses a value after --full, which is where a misplaced name lands", () => {
    expect(() => destroyBody("feature-x", { confirm: "feature-x", full: "feature-y" })).toThrow("--full takes no value");
    expect(() => destroyBody("feature-x", { confirm: "feature-x", since: true })).toThrow("--since needs a duration");
  });
});
