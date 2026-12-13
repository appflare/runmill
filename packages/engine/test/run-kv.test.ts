/**
 * A run in key-value storage (see `src/do/run-store.ts`): its record, its
 * steps and, on a lean run object, its `_rm_meta` keys. These tests hold what
 * the move to key-value storage must not give up: writes to both stores in
 * one transaction commit together or not at all, a run the ladder left in SQL
 * moves in one transaction, the values the engine allows still fit, and
 * deleting a run leaves nothing in either store.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  bootstrapMeta,
  DO_MIGRATIONS,
  ensureFormat,
  MAX_INLINE_BYTES,
  runDOName,
  setLegacyLayout,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { metaSet } from "../src/do/schema";
import { readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_PRUNE: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  destroy(): Promise<{ destroyed: boolean }>;
}

let seq = 0;
const raw = (ns: DurableObjectNamespace, name: string) => ns.get(ns.idFromName(name)) as unknown as DurableObjectStub;

/** What an object holds in either store: its SQL schema, and its keys. */
const holdings = (ns: DurableObjectNamespace, name: string) =>
  runInDurableObject(raw(ns, name), async (_i, state) => ({
    schema: state.storage.sql
      .exec(`SELECT type, name FROM sqlite_master WHERE name NOT LIKE '_cf_%' ORDER BY name`)
      .toArray()
      .map((r) => `${String(r.type)} ${String(r.name)}`),
    keys: [...state.storage.kv.list()].map(([k]) => k),
  }));

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("a write to both stores in one transaction", () => {
  // The engine relies on this: a step's result goes to key-value storage
  // and its span or attempt rows to SQL, a settle writes the record and the
  // attempt's end, the move from SQL writes keys and deletes rows. Cloudflare's
  // documentation says each store's writes are transactional and that
  // `transactionSync` rolls back when its callback throws; it does not say in
  // so many words that one transaction spans both. This is the proof.
  it("commits neither when the transaction throws between them", async () => {
    const seen = await runInDurableObject(raw(env.RUNMILL, `kv-tx-${++seq}`), async (_i, state) => {
      const sql = state.storage.sql;
      sql.exec(`CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID`);
      let thrown: unknown;
      try {
        state.storage.transactionSync(() => {
          state.storage.kv.put("first", "kv");
          sql.exec(`INSERT INTO t (k, v) VALUES ('second', 'sql')`);
          state.storage.kv.put("third", "kv");
          throw new Error("between the writes");
        });
      } catch (err) {
        thrown = err;
      }
      const inside = {
        kv: [...state.storage.kv.list()].map(([k]) => k),
        rows: sql.exec(`SELECT k FROM t`).toArray().length,
      };
      // The same writes outside a transaction stay: the reads above see what
      // was written, so an empty answer is the rollback.
      state.storage.kv.put("first", "kv");
      sql.exec(`INSERT INTO t (k, v) VALUES ('second', 'sql')`);
      const outside = {
        kv: [...state.storage.kv.list()].map(([k]) => k),
        rows: sql.exec(`SELECT k FROM t`).toArray().length,
      };
      return { thrown: String(thrown), inside, outside };
    });
    expect(seen.thrown).toContain("between the writes");
    expect(seen.inside).toEqual({ kv: [], rows: 0 });
    expect(seen.outside).toEqual({ kv: ["first"], rows: 1 });
  });
});

describe("a run the ladder left in SQL", () => {
  /** A full object at the current format, named, holding a run row and steps. */
  async function ladderRun(name: string, envName: string, runId: string, steps: Array<[string, string | null]>) {
    await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => {
      const sql = state.storage.sql;
      ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS);
      metaSet(sql, "do_env", envName);
      metaSet(sql, "do_role", "run");
      metaSet(sql, "do_key", runId);
      sql.exec(
        `INSERT INTO run (id, task_id, status, payload, run_attempts, run_format, created_at, updated_at, info, index_state)
         VALUES (?, 'simple', 'completed', ?, 1, 1, 1000, 2000, '{}', '{}')`,
        runId,
        superjson.stringify({ n: 1 })
      );
      steps.forEach(([key, error], i) =>
        sql.exec(
          `INSERT INTO memo (key, id, kind, seq, status, attempts, result, error, created_at)
           VALUES (?, ?, 'step', ?, ?, 1, ?, ?, 1000)`,
          key,
          key.split("#")[0],
          i,
          error === null ? "completed" : "failed",
          error === null ? superjson.stringify(i) : null,
          error
        )
      );
    });
  }

  const sqlCounts = (name: string) =>
    runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => ({
      run: Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM run`).one().n),
      memo: Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM memo`).one().n),
      keys: [...state.storage.kv.list()].map(([k]) => k),
    }));

  it("moves into key-value storage when the engine opens it, and reads the same", async () => {
    const envName = `kv-move-${++seq}`;
    setLegacyLayout(envName, true);
    const runId = `run_kvmove${seq}` as RunId;
    const name = runDOName(envName, runId);
    await ladderRun(name, envName, runId, [
      ["a#0", null],
      ["b#0", null],
    ]);
    const state = await (raw(env.RUNMILL, name) as unknown as RunStub).getState();
    expect(state.status).toBe("completed");
    expect(state.steps.map((s) => [s.id, superjson.parse(s.result!)])).toEqual([
      ["a", 0],
      ["b", 1],
    ]);
    expect(await sqlCounts(name)).toEqual({ run: 0, memo: 0, keys: ["memo:a#0", "memo:b#0", "run"] });
  });

  it("moves in one transaction: a step that fails to convert leaves the run in SQL and nothing in key-value storage", async () => {
    const envName = `kv-move-${++seq}`;
    setLegacyLayout(envName, true);
    const runId = `run_kvmove${seq}` as RunId;
    const name = runDOName(envName, runId);
    // The run row and the first step convert; the second step's error is
    // not JSON, so the move throws after it wrote the record and one step.
    await ladderRun(name, envName, runId, [
      ["a#0", null],
      ["b#0", "{not json"],
    ]);
    await expect((raw(env.RUNMILL, name) as unknown as RunStub).getState()).rejects.toThrow();
    expect(await sqlCounts(name)).toEqual({ run: 1, memo: 2, keys: [] });
  });
});

describe("the largest values the engine allows", () => {
  it("fit: a payload and an output at the inline limit, with text outside Latin-1", async () => {
    // Stored as text, a string with one character outside Latin-1 takes two
    // bytes a character, so the record holding both values would pass the
    // storage's value limit; as UTF-8 bytes they take what SQL took.
    const envName = `kv-size-${++seq}`;
    const runId = `run_kvsize${seq}` as RunId;
    const wrapper = superjson.stringify({ blob: "" }).length + 16;
    const blob = "€" + "x".repeat(MAX_INLINE_BYTES - wrapper);
    const payload = superjson.stringify({ blob });
    expect(new TextEncoder().encode(payload).byteLength).toBeLessThanOrEqual(MAX_INLINE_BYTES);
    const stub = raw(env.RUNMILL, runDOName(envName, runId)) as unknown as RunStub;
    const done = await stub.start({ env: envName, runId, taskId: "echo-blob", payload });
    expect(done.status).toBe("completed");
    expect(superjson.parse(done.output!)).toBe(blob);
    const stored = await runInDurableObject(raw(env.RUNMILL, runDOName(envName, runId)), async (_i, state) => {
      const run = readRun(state)!;
      return { payload: run.payload === payload, output: run.output === done.output };
    });
    expect(stored).toEqual({ payload: true, output: true });
  });
});

describe("an error that is not text", () => {
  it("is stored as text, so the run still settles", async () => {
    // Key-value storage clones a value instead of writing its JSON, and a
    // clone of a function or a symbol throws where JSON dropped it.
    const envName = `kv-odd-${++seq}`;
    const runId = `run_kvodd${seq}` as RunId;
    const stub = raw(env.RUNMILL, runDOName(envName, runId)) as unknown as RunStub;
    const done = await stub.start({ env: envName, runId, taskId: "odd-error", payload: superjson.stringify(null) });
    expect(done.status).toBe("failed");
    expect(done.error).toMatchObject({ name: "Error", message: expect.stringContaining("a function") });
  });
});

describe("a runtime without key-value storage", () => {
  it("is refused with an error that names what to update", async () => {
    const envName = `kv-missing-${++seq}`;
    const runId = `run_kvmissing${seq}` as RunId;
    const message = await runInDurableObject(raw(env.RUNMILL, runDOName(envName, runId)), async (instance, state) => {
      // A local runtime from before September 2025 has no `kv` on storage.
      Object.defineProperty(state.storage, "kv", { configurable: true, value: undefined });
      try {
        await (instance as unknown as RunStub).start({
          env: envName,
          runId,
          taskId: "simple",
          payload: superjson.stringify({ n: 1 }),
        });
        return "started";
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      } finally {
        delete (state.storage as unknown as Record<string, unknown>).kv;
      }
    });
    expect(message).toMatch(/no ctx\.storage\.kv.*Update wrangler/);
  });
});

describe("deleting a run", () => {
  it("leaves nothing in either store, by destroy", async () => {
    const envName = `kv-destroy-${++seq}`;
    setLegacyLayout(envName, false);
    const runId = `run_kvdestroy${seq}` as RunId;
    const name = runDOName(envName, runId);
    const stub = raw(env.RUNMILL, name) as unknown as RunStub;
    // Steps, logs and metadata: keys and lazy tables both.
    expect((await stub.start({ env: envName, runId, taskId: "observant", payload: superjson.stringify(null) })).status).toBe(
      "completed"
    );
    const before = await holdings(env.RUNMILL, name);
    expect(before.keys).toContain("run");
    expect(before.keys.some((k) => k.startsWith("memo:"))).toBe(true);
    expect(before.schema).toContain("view _rm_meta");
    expect((await stub.destroy()).destroyed).toBe(true);
    expect(await holdings(env.RUNMILL, name)).toEqual({ schema: [], keys: [] });
  });

  it("leaves nothing in either store, by retention", async () => {
    const envName = `kv-prune-${++seq}`;
    const runId = `run_kvprune${seq}` as RunId;
    const name = runDOName(envName, runId);
    const stub = raw(env.RUNMILL_PRUNE, name) as unknown as RunStub;
    expect((await stub.start({ env: envName, runId, taskId: "observant", payload: superjson.stringify(null) })).status).toBe(
      "completed"
    );
    expect((await holdings(env.RUNMILL_PRUNE, name)).keys).toContain("run");
    await until(() => holdings(env.RUNMILL_PRUNE, name), (h) => h.keys.length === 0, "the run's deletion");
    expect(await holdings(env.RUNMILL_PRUNE, name)).toEqual({ schema: [], keys: [] });
  });
});
