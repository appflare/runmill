/**
 * A run in key-value storage (see `src/do/run-store.ts`): its record, its
 * steps and its meta keys. These tests hold what key-value storage must
 * not give up: writes to both stores in one transaction commit together or
 * not at all, a run object's format is on its `run` key whatever it holds
 * (see `RUN_KEY`), the values the engine allows still fit, and deleting a
 * run leaves nothing in either store.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  assertCallerKey,
  assertTokenId,
  ENGINE_FORMAT_VERSION,
  EngineError,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_INLINE_BYTES,
  MAX_TOKEN_ID_LENGTH,
  queueDOName,
  runDOName,
  tokenDOName,
  setLegacyLayout,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { MAX_ERROR_MESSAGE, MAX_ERROR_STACK } from "../src/serialize";
import { MemoRows } from "../src/do/run-store";
import { defineRunmill } from "../src/do/index";
import { setAlarmFault, setCoupledWriteInjector } from "../src/test-hooks";
import { editRun, readRun } from "./fixtures/run-record";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_PRUNE: DurableObjectNamespace;
  }
}

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  cancel(): Promise<{ canceled: boolean; pending: boolean }>;
  completeWaitpoint(
    tokenId: string,
    resultJson: string,
    opts?: { delivery?: string; keepIfEarly?: boolean }
  ): Promise<boolean | string>;
  destroy(): Promise<{ destroyed: boolean }>;
  recordChildren(args: {
    env: string;
    runId: RunId;
    children: Array<{ runId: RunId; taskId: string; createdAt: number }>;
  }): Promise<void>;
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
  // attempt's end. Cloudflare's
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

describe("a status write that fails between its two stores", () => {
  // A cancel writes the run's record, in key-value storage, and removes the
  // completions the run kept (`kept_completion`), in SQL: one change. A fault
  // between the two keeps neither, and the object then answers from what is
  // stored, not from the record it held in memory for the write.
  it("keeps neither, and the next read sees the record as it was", async () => {
    const envName = `kv-status-tx-${++seq}`;
    const runId = `run_kvstatustx${seq}` as RunId;
    const name = runDOName(envName, runId);
    const stub = () => raw(env.RUNMILL, name) as unknown as RunStub;
    const parked = await stub().start({
      env: envName,
      runId,
      taskId: "gate-echo",
      payload: superjson.stringify({ token: `tok-status-tx-${seq}` }),
    });
    expect(parked.status).toBe("waiting");
    // A child's completion that came before the wait it is for is kept.
    expect(
      await stub().completeWaitpoint(`$child:run_early${seq}`, superjson.stringify(1), { keepIfEarly: true })
    ).toBe(true);
    const stored = () =>
      runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => ({
        status: readRun(state)?.status,
        kept: state.storage.sql.exec(`SELECT COUNT(*) AS n FROM kept_completion`).one().n,
      }));
    expect(await stored()).toEqual({ status: "waiting", kept: 1 });

    setCoupledWriteInjector((args) =>
      args.env === envName && args.site === "run-status" ? new Error("between the stores") : undefined
    );
    try {
      await expect(stub().cancel()).rejects.toThrow("between the stores");
    } finally {
      setCoupledWriteInjector(undefined);
    }
    expect(await stored()).toEqual({ status: "waiting", kept: 1 });
    // The same instance, which held the canceled record while it wrote it.
    expect((await stub().getState()).status).toBe("waiting");

    expect(await stub().cancel()).toMatchObject({ canceled: true });
    expect(await stored()).toEqual({ status: "canceled", kept: 0 });
  });
});

describe("a run object's format", () => {
  /** Everything the object holds, values included, read without the engine. */
  const contents = (name: string) =>
    runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => ({
      schema: state.storage.sql
        .exec(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '_cf_%' ORDER BY name`)
        .toArray(),
      kv: [...state.storage.kv.list()],
      alarm: await state.storage.getAlarm(),
    }));

  /** Change the object's `run` key, then drop the instance so the next call opens it again. */
  async function setFormat(name: string, format: unknown): Promise<void> {
    await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => {
      const held = state.storage.kv.get<Record<string, unknown>>("run")!;
      state.storage.kv.put("run", { ...held, format });
    });
    await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => {
      try {
        state.abort("reopen");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
  }

  /** A call that may land on the instance `setFormat` dropped first. */
  async function settled<T>(call: () => Promise<T>): Promise<{ value?: T; error?: string }> {
    let last = "";
    for (let i = 0; i < 20; i++) {
      try {
        return { value: await call() };
      } catch (err) {
        last = String(err);
        if (!/reopen|outputGateBroken|reset/i.test(last)) return { error: last };
      }
    }
    return { error: last };
  }

  it("is on the cancel that came before the first start, the one key the object holds", async () => {
    const envName = `kv-fmt-${++seq}`;
    const runId = `run_kvfmt${seq}` as RunId;
    const name = runDOName(envName, runId);
    const stub = raw(env.RUNMILL, name) as unknown as RunStub;
    expect(await stub.cancel()).toEqual({ canceled: true, pending: true });
    const held = await contents(name);
    expect(held.schema).toEqual([]);
    expect(held.kv.map(([k]) => k)).toEqual(["run"]);
    expect(held.kv[0]![1]).toEqual({
      format: ENGINE_FORMAT_VERSION,
      pruneAt: held.alarm,
    });
    // The first start turns it into the run, born canceled and named, and
    // keeps the stub's expiry.
    const snap = await stub.start({ env: envName, runId, taskId: "simple", payload: superjson.stringify({ n: 1 }) });
    expect(snap.status).toBe("canceled");
    expect(await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => readRun(state))).toMatchObject({
      format: ENGINE_FORMAT_VERSION,
      env: envName,
      id: runId,
      pruneAt: held.alarm,
    });
  });

  it("is not made by a completion that reaches an object with no run", async () => {
    const envName = `kv-nokeep-${++seq}`;
    const runId = `run_kvnokeep${seq}` as RunId;
    const name = runDOName(envName, runId);
    const stub = raw(env.RUNMILL, name) as unknown as RunStub;
    // The object holds a cancel that came before its run, and no run; a
    // call that addressed it since named it in memory, so a completion
    // reaches it. (One that reaches a fresh object is refused before.)
    await stub.cancel();
    await stub.recordChildren({ env: envName, runId, children: [] });
    const before = await holdings(env.RUNMILL, name);
    // A child's completion, which a run would keep for a wait it has not made.
    expect(await stub.completeWaitpoint(`$child:run_kvnokeepchild${seq}`, superjson.stringify(1), { keepIfEarly: true })).toBe(
      false
    );
    expect(await holdings(env.RUNMILL, name)).toEqual(before);
  });

  it("expires on its alarm even after a call named the object in memory", async () => {
    const envName = `kv-cancel-expire-${++seq}`;
    const runId = `run_kvcancelexpire${seq}` as RunId;
    const name = runDOName(envName, runId);
    const stub = raw(env.RUNMILL, name) as unknown as RunStub;
    expect(await stub.cancel()).toMatchObject({ canceled: true, pending: true });
    // The same instance is named by this call, and holds no run to record on.
    await stub.recordChildren({ env: envName, runId, children: [{ runId: `run_kvchild${seq}` as RunId, taskId: "simple", createdAt: 1 }] });
    // The stub is due now.
    await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => {
      const held = state.storage.kv.get<Record<string, unknown>>("run")!;
      state.storage.kv.put("run", { ...held, pruneAt: Date.now() - 1 });
    });
    expect(await runDurableObjectAlarm(raw(env.RUNMILL, name))).toBe(true);
    expect(await holdings(env.RUNMILL, name)).toEqual({ schema: [], keys: [] });
  });

  it("is what a destroy reports as held, on an object only named in memory", async () => {
    const envName = `kv-destroy-named-${++seq}`;
    const stub = (runId: RunId) => raw(env.RUNMILL, runDOName(envName, runId)) as unknown as RunStub;
    // Nothing: named by a call that wrote nothing.
    const bare = `run_kvbare${seq}` as RunId;
    await stub(bare).recordChildren({ env: envName, runId: bare, children: [] });
    expect(await stub(bare).destroy()).toMatchObject({ destroyed: false });
    // A cancel stub, then the same naming call.
    const held = `run_kvheld${seq}` as RunId;
    await stub(held).cancel();
    await stub(held).recordChildren({ env: envName, runId: held, children: [] });
    expect(await stub(held).destroy()).toMatchObject({ destroyed: true });
    expect(await holdings(env.RUNMILL, runDOName(envName, held))).toEqual({ schema: [], keys: [] });
  });

  it("is not needed by a report of children that reaches no run: it writes nothing", async () => {
    const envName = `kv-fmt-${++seq}`;
    const child = { runId: "run_kvfmtchild" as RunId, taskId: "simple", createdAt: Date.now() };
    // An object nothing has written to.
    const runId = `run_kvfmt${seq}` as RunId;
    const name = runDOName(envName, runId);
    const stub = raw(env.RUNMILL, name) as unknown as RunStub;
    await stub.recordChildren({ env: envName, runId, children: [child] });
    expect(await contents(name)).toEqual({ schema: [], kv: [], alarm: null });
    // A run that is gone.
    const gone = `run_kvfmtgone${seq}` as RunId;
    const goneName = runDOName(envName, gone);
    const goneStub = raw(env.RUNMILL, goneName) as unknown as RunStub;
    await goneStub.start({ env: envName, runId: gone, taskId: "simple", payload: superjson.stringify({ n: 1 }) });
    expect((await goneStub.destroy()).destroyed).toBe(true);
    await goneStub.recordChildren({ env: envName, runId: gone, children: [child] });
    expect(await contents(goneName)).toEqual({ schema: [], kv: [], alarm: null });
  });

  it("refuses a newer format without writing anything, on a run and on a cancel", async () => {
    const envName = `kv-fmt-${++seq}`;
    // A run parked on a token: a record, steps, and a lazy table or two.
    const parkedId = `run_kvfmtpark${seq}` as RunId;
    const parked = runDOName(envName, parkedId);
    const parkedStub = () => raw(env.RUNMILL, parked) as unknown as RunStub;
    expect(
      (await parkedStub().start({ env: envName, runId: parkedId, taskId: "approval", payload: superjson.stringify(null) }))
        .status
    ).toBe("waiting");
    // A cancel that came before its run.
    const earlyId = `run_kvfmtearly${seq}` as RunId;
    const early = runDOName(envName, earlyId);
    const earlyStub = () => raw(env.RUNMILL, early) as unknown as RunStub;
    await earlyStub().cancel();
    for (const name of [parked, early]) await setFormat(name, ENGINE_FORMAT_VERSION + 1);
    const before = { parked: await contents(parked), early: await contents(early) };

    const refused = `storage format is v${ENGINE_FORMAT_VERSION + 1}`;
    expect((await settled(() => parkedStub().getState())).error).toContain(refused);
    expect((await settled(() => parkedStub().cancel())).error).toContain(refused);
    expect((await settled(() => earlyStub().cancel())).error).toContain(refused);
    expect(
      (await settled(() => earlyStub().start({ env: envName, runId: earlyId, taskId: "simple", payload: "null" }))).error
    ).toContain(refused);
    expect((await settled(() => earlyStub().destroy())).error).toContain(refused);
    expect({ parked: await contents(parked), early: await contents(early) }).toEqual(before);

    // An older format than this engine's was never written, and is not opened either.
    await setFormat(parked, ENGINE_FORMAT_VERSION - 1);
    expect((await settled(() => parkedStub().getState())).error).toMatch(/migration sequence is incomplete/);

    // Put back, the run carries on.
    await setFormat(parked, ENGINE_FORMAT_VERSION);
    expect((await settled(() => parkedStub().getState())).value?.status).toBe("waiting");
  });

  it("refuses a format that is not a number on every call, not only the first", async () => {
    const envName = `kv-fmt-nan-${++seq}`;
    const runId = `run_kvfmtnan${seq}` as RunId;
    const name = runDOName(envName, runId);
    const stub = () => raw(env.RUNMILL, name) as unknown as RunStub;
    expect(
      (await stub().start({ env: envName, runId, taskId: "approval", payload: superjson.stringify(null) })).status
    ).toBe("waiting");
    await setFormat(name, String(ENGINE_FORMAT_VERSION + 1));
    const before = await contents(name);
    const refused = "carries no numeric format";
    // The same instance answers each of these in turn.
    expect((await settled(() => stub().getState())).error).toContain(refused);
    expect((await settled(() => stub().getState())).error).toContain(refused);
    expect((await settled(() => stub().cancel())).error).toContain(refused);
    expect((await settled(() => stub().start({ env: envName, runId, taskId: "simple", payload: "null" }))).error).toContain(
      refused
    );
    expect((await settled(() => stub().destroy())).error).toContain(refused);
    expect(await contents(name)).toEqual(before);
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

describe("an error too large to store whole", () => {
  // 400,000 characters with one outside Latin-1: whole, the message and its
  // stack would take about 1.6 MB of the run record, and the settle that
  // wrote them was refused (SQLITE_TOOBIG), leaving the run running.
  for (const inStep of [false, true]) {
    it(`is cut to its limit, so the run settles failed with it, thrown ${inStep ? "in a step" : "by the body"}`, async () => {
      const envName = `kv-huge-${++seq}`;
      const runId = `run_kvhuge${seq}` as RunId;
      const stub = raw(env.RUNMILL, runDOName(envName, runId)) as unknown as RunStub;
      const done = await stub.start({ env: envName, runId, taskId: "huge-error", payload: superjson.stringify({ inStep }) });
      expect(done.status).toBe("failed");
      // The run's error, and in a step the step's, which the run's names.
      const errors = [done.error!];
      if (inStep) {
        expect(done.error!.message).toMatch(/^step "fails" failed/);
        const failed = done.steps.find((s) => s.id === "fails");
        expect(failed?.status).toBe("failed");
        errors.push(failed!.error!);
        expect(failed!.error!.message).toMatch(/… \[391808 more characters cut\]$/);
      } else {
        expect(done.error!.message).toMatch(/… \[391808 more characters cut\]$/);
      }
      for (const error of errors) {
        expect(error.message).toMatch(/x{1000}/);
        expect(error.message.length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE + 64);
        expect(error.stack === undefined || error.stack.length <= MAX_ERROR_STACK + 64).toBe(true);
      }
    });
  }
});

describe("a thrown value that cannot be read the usual way", () => {
  for (const kind of ["null-proto", "stack-getter"] as const) {
    for (const inStep of [false, true]) {
      it(`settles the run failed: ${kind}, thrown from ${inStep ? "a step" : "the body"}`, async () => {
        const envName = `kv-odd-${++seq}`;
        const runId = `run_kvodd${seq}` as RunId;
        const stub = raw(env.RUNMILL, runDOName(envName, runId)) as unknown as RunStub;
        const done = await stub.start({ env: envName, runId, taskId: "odd-throw", payload: superjson.stringify({ kind, inStep }) });
        expect(done.status).toBe("failed");
        const error = inStep ? done.steps.find((s) => s.id === "fails")?.error : done.error;
        if (kind === "null-proto") {
          expect(error).toMatchObject({ name: "Error", message: "[object Object]" });
        } else {
          expect(error).toMatchObject({ name: "Error", message: "a stack that throws", stack: "(could not be read)" });
        }
      });
    }
  }
});

describe("a record too large to store at its settle", () => {
  it("settles the run failed with an error that says so, without the output", async () => {
    const envName = `kv-toobig-${++seq}`;
    const runId = `run_kvtoobig${seq}` as RunId;
    const name = runDOName(envName, runId);
    const token = `tok-toobig-${seq}`;
    const stub = () => raw(env.RUNMILL, name) as unknown as RunStub;
    const parked = await stub().start({ env: envName, runId, taskId: "gate-echo", payload: superjson.stringify({ token }) });
    expect(parked.status).toBe("waiting");
    // Every input a run is triggered with is bounded, and an output at the
    // inline limit fits next to a payload at it. A record that is too large
    // anyway (a bound this engine has missed, or storage's own limit lower
    // than here) is made here by hand: 1.4 MB more, on a fresh instance.
    await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) =>
      editRun(state, (run) => {
        run.info = { ...run.info, pad: "z".repeat(1_400_000) };
      })
    );
    await runInDurableObject(raw(env.RUNMILL, name), async (_i, state) => {
      try {
        state.abort("reopen");
      } catch {
        // abort() throws by design once it has scheduled the reset.
      }
    }).catch(() => {});
    // The token's result is the output: about 1 MB more.
    const tokenStub = raw(env.RUNMILL, tokenDOName(envName, token)) as unknown as {
      completeTokenById(a: { env: string; key: string; resultJson: string }): Promise<boolean>;
    };
    await tokenStub.completeTokenById({ env: envName, key: token, resultJson: superjson.stringify({ note: "n".repeat(1_000_000) }) });
    const done = await until(
      async () => {
        try {
          return await stub().getState();
        } catch {
          return undefined;
        }
      },
      (s) => s !== undefined && s.status !== "waiting" && s.status !== "running",
      "the run's settle"
    );
    expect(done!.status).toBe("failed");
    expect(done!.output).toBeUndefined();
    expect(done!.error).toMatchObject({ name: "EngineError", message: expect.stringMatching(/does not fit in its record.*spillTo/) });
  });

  it("refuses a step too large to store with an error that says so", async () => {
    const message = await runInDurableObject(raw(env.RUNMILL, `kv-bigstep-${++seq}`), async (_i, state) => {
      try {
        new MemoRows(state.storage.kv).put("big#0", {
          id: "big",
          kind: "step",
          seq: 0,
          status: "completed",
          attempts: 1,
          createdAt: 0,
          result: new Uint8Array(3_000_000),
        });
        return "stored";
      } catch (err) {
        return `${(err as Error).name}: ${(err as Error).message}`;
      }
    });
    expect(message).toMatch(/^EngineError: step "big" is too large to store \(.*SQLITE_TOOBIG.*\)/);
  });

  it("is not reached through an idempotency key: one longer than the limit is refused at trigger", async () => {
    const envName = `kv-key-${++seq}`;
    const queue = raw(env.RUNMILL, queueDOName(envName, "keys")) as unknown as {
      enqueue(a: Record<string, unknown>): Promise<{ runId: RunId }>;
    };
    const item = { env: envName, queue: "keys", taskId: "simple", payload: superjson.stringify({ n: 1 }) };
    await expect(queue.enqueue({ ...item, idempotencyKey: "k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1) })).rejects.toThrow(
      /idempotency key of 513 characters; expected at most 512/
    );
    expect(() => assertCallerKey("k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1))).toThrow(EngineError);
    expect((await queue.enqueue({ ...item, idempotencyKey: "k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH) })).runId).toBeTruthy();
  });
});

describe("a waitpoint token id", () => {
  it("is refused past 512 characters: the run fails with an EngineError, and 512 parks", async () => {
    const start = async (token: string) => {
      const envName = `kv-tokid-${++seq}`;
      const runId = `run_kvtokid${seq}` as RunId;
      const stub = raw(env.RUNMILL, runDOName(envName, runId)) as unknown as RunStub;
      return stub.start({ env: envName, runId, taskId: "gate-echo", payload: superjson.stringify({ token }) });
    };
    const refused = await start("t".repeat(MAX_TOKEN_ID_LENGTH + 1));
    expect(refused.status).toBe("failed");
    expect(refused.error).toMatchObject({
      name: "EngineError",
      message: expect.stringMatching(/wait\.forToken: invalid waitpoint token id of 513 characters; expected at most 512/),
    });
    expect((await start("t".repeat(MAX_TOKEN_ID_LENGTH))).status).toBe("waiting");
    expect(() => assertTokenId("t".repeat(MAX_TOKEN_ID_LENGTH + 1), "wait.complete")).toThrow(EngineError);
  });
});

describe("payloads.threshold", () => {
  it("is refused above the inline limit, where a value under it would not fit in the run's record", () => {
    const define = (threshold: number) =>
      defineRunmill({}, { binding: "RUNMILL", payloads: { spillTo: "R2_PAYLOADS", threshold } });
    expect(() => define(MAX_INLINE_BYTES + 1)).toThrow(/payloads\.threshold must be a whole number of bytes from 1 to 1048576/);
    expect(() => define(MAX_INLINE_BYTES)).not.toThrow();
  });
});

describe("a completion and a status write", () => {
  // Both run on a run object whatever it holds, and a run can hold
  // thousands of steps: neither may read them all. Counted here by the
  // key-value calls the object makes while each runs, on a run of 1 step
  // and one of 1,000, both parked on a token.
  interface Counts {
    lists: number;
    gets: number;
  }
  /** Count the key-value reads the object makes while `act` runs. */
  async function counted(name: string, act: (instance: RunStub) => Promise<unknown>): Promise<Counts> {
    return runInDurableObject(raw(env.RUNMILL, name), async (instance, state) => {
      const proto = Object.getPrototypeOf(state.storage.kv) as SyncKvStorage;
      const { get, list } = proto;
      const counts: Counts = { lists: 0, gets: 0 };
      proto.get = function (this: SyncKvStorage, ...args: Parameters<SyncKvStorage["get"]>) {
        counts.gets++;
        return get.apply(this, args);
      } as SyncKvStorage["get"];
      proto.list = function (this: SyncKvStorage, ...args: Parameters<SyncKvStorage["list"]>) {
        counts.lists++;
        return list.apply(this, args);
      } as SyncKvStorage["list"];
      try {
        await act(instance as unknown as RunStub);
      } finally {
        proto.get = get;
        proto.list = list;
      }
      return counts;
    });
  }

  async function parked(steps: number): Promise<{ name: string; token: string; envName: string }> {
    const envName = `kv-cost-${++seq}`;
    const runId = `run_kvcost${seq}` as RunId;
    const name = runDOName(envName, runId);
    const token = `tok-cost-${seq}`;
    const stub = raw(env.RUNMILL, name) as unknown as RunStub;
    const snap = await stub.start({
      env: envName,
      runId,
      taskId: "steps-then-gate",
      payload: superjson.stringify({ n: steps, token }),
    });
    expect(snap.status).toBe("waiting");
    expect(snap.steps).toHaveLength(steps + 1);
    return { name, token, envName };
  }

  it("apply a completion that came before the wait without listing the steps again", async () => {
    const lists = async (steps: number) => {
      const envName = `kv-early-${++seq}`;
      const runId = `run_kvearly${seq}` as RunId;
      const token = `tok-early-${seq}`;
      // Completed with no one waiting: the token object holds it for the
      // first run that registers, which is this one when it parks.
      const tokenStub = raw(env.RUNMILL, tokenDOName(envName, token)) as unknown as {
        completeTokenById(a: { env: string; key: string; resultJson: string }): Promise<boolean>;
      };
      expect(await tokenStub.completeTokenById({ env: envName, key: token, resultJson: superjson.stringify({ note: "early" }) })).toBe(true);
      let done: RunSnapshot | undefined;
      const counts = await counted(runDOName(envName, runId), async (run) => {
        done = await run.start({ env: envName, runId, taskId: "steps-then-gate", payload: superjson.stringify({ n: steps, token }) });
      });
      return { counts, status: done?.status };
    };
    const small = await lists(1);
    const large = await lists(1_000);
    expect(large.status).toBe("completed");
    // Each of the two passes (the one that parks and the one the completion
    // owes) reads the steps to replay them, twice (`#replayMemo` and the
    // executor), and the snapshot `start` answers with reads them once:
    // five, and none for applying the completion.
    expect(large.counts.lists).toBe(5);
    expect(large.counts.lists).toBe(small.counts.lists);
  }, 120_000);

  it("read the same few keys on a run of 1,000 steps as on a run of 1, and list none of them", async () => {
    const cost = async (steps: number) => {
      const complete = await parked(steps);
      // The alarm a completion with a delivery arms is held off, so what is
      // counted is the completion, not the pass it owes.
      setAlarmFault(complete.envName);
      const completion = await counted(complete.name, (run) =>
        run.completeWaitpoint(complete.token, superjson.stringify({ note: "n" }), { delivery: "d1" })
      );
      const answered = await counted(complete.name, (run) =>
        run.completeWaitpoint(complete.token, superjson.stringify({ note: "n" }), { delivery: "d1" })
      );
      setAlarmFault(undefined);
      // A cancel's status write; its duties then go on from the alarm.
      const cancel = await parked(steps);
      setAlarmFault(cancel.envName);
      const status = await counted(cancel.name, (run) => run.cancel());
      setAlarmFault(undefined);
      return { completion, answered, status };
    };
    const small = await cost(1);
    const large = await cost(1_000);
    // A list reads every step, so none is allowed but one: the cancel's
    // `cancel-batches` duty, run once per run, which looks among the waits
    // for open batches to unwind.
    expect(large.completion.lists).toBe(0);
    expect(large.answered.lists).toBe(0);
    expect(large.status.lists).toBe(1);
    expect(large).toEqual(small);
  }, 120_000);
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
    expect(before.schema).toContain("table logs");
    expect(before.schema).not.toContain("table _rm_meta");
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
