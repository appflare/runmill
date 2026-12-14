/**
 * A call a task body makes without an `idempotencyKey` is named by the digest
 * of its payload as superjson writes it, and that name is stored in every
 * run's memo and derives its child's id. A serializer that wrote the same
 * value differently after an upgrade would rename every recorded call, so
 * every run in flight would start its children again. `superjson` is pinned
 * to an exact version for that reason, and this test fixes what it writes for
 * the values it treats specially, so an upgrade that changes any of them
 * fails here first.
 */
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import { digest128 } from "../src/index";

describe("the serialized form that names a call", () => {
  it("is unchanged for a Date, a Map, a Set, undefined and a bigint", () => {
    const payload = {
      at: new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6)),
      tags: new Set(["a", "b"]),
      byId: new Map<string, number>([["x", 1]]),
      missing: undefined,
      big: 12345678901234567890n,
    };
    const text = superjson.stringify(payload);
    expect(text).toBe(
      '{"json":{"at":"2026-01-02T03:04:05.006Z","tags":["a","b"],"byId":[["x",1]],"missing":null,' +
        '"big":"12345678901234567890"},"meta":{"values":{"at":["Date"],"tags":["set"],"byId":["map"],' +
        '"missing":["undefined"],"big":["bigint"]},"v":1}}'
    );
    expect(digest128(text)).toBe("6e626c93fb161e7ca7dcf32fc85ff5bb");
  });
});
