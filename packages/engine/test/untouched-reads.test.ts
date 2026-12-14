/**
 * A listing reads every index bucket its window touches, and a tag listing
 * reads the tag's object. Reading one nothing was ever written to must not
 * create it: a fresh object's schema is about 180 rows written and 400 KB
 * stored, kept for good, and a sparse listing over a long window would pay
 * that for thousands of empty buckets.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { indexDOName, tagDOName, type IndexMetricsSlice, type IndexRow } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

const ENV = "untouched-reads";

interface ReadStub {
  indexQuery(args: { env: string; key: string; since: number; until: number; limit: number }): Promise<IndexRow[]>;
  indexScan(args: { env: string; key: string; since: number; until: number; limit: number }): Promise<IndexRow[]>;
  indexMetrics(args: {
    env: string;
    key: string;
    since: number;
    until: number;
    bucketMs: number;
  }): Promise<IndexMetricsSlice>;
  tagQuery(args: { env: string; key: string; limit?: number }): Promise<IndexRow[]>;
}

const stubOf = (name: string) =>
  env.RUNMILL.get(env.RUNMILL.idFromName(name)) as unknown as ReadStub & DurableObjectStub;

/** How many tables the object holds, and how large its database is. */
const storageOf = (name: string) =>
  runInDurableObject(stubOf(name), async (_i, state) => ({
    tables: state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().length,
    bytes: state.storage.sql.databaseSize,
  }));

describe("reads of an object nothing was written to", () => {
  it("an index bucket answers empty to a query, a scan and a metrics read, and is not created", async () => {
    const key = "490000:0";
    const name = indexDOName(ENV, 490000, 0);
    const window = { env: ENV, key, since: 0, until: Date.now() + 3_600_000 };

    expect(await stubOf(name).indexQuery({ ...window, limit: 100 })).toEqual([]);
    expect(await stubOf(name).indexScan({ ...window, limit: 100 })).toEqual([]);
    expect(await stubOf(name).indexMetrics({ ...window, bucketMs: 3_600_000 })).toEqual({
      buckets: [],
      tasks: [],
      samples: [],
      capped: false,
    });

    const after = await storageOf(name);
    expect(after.tables).toBe(0);
    // An empty SQLite database is at most one page.
    expect(after.bytes).toBeLessThanOrEqual(4096);
  });

  it("a tag answers empty and is not created", async () => {
    const name = tagDOName(ENV, "never-used");
    expect(await stubOf(name).tagQuery({ env: ENV, key: "never-used", limit: 10 })).toEqual([]);
    expect((await storageOf(name)).tables).toBe(0);
  });
});
