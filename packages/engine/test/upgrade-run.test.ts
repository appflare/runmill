/**
 * A run stored by an engine before format 32 moves to the run store and
 * carries on. Format 32 keeps a run's start facts, bookkeeping, current
 * attempt and code version on its row and each step's span on the step's
 * memo row; an older object keeps them in `_rm_meta`, `run_attempt`,
 * `run_version` and `run_span`. Its rung converts the object in place, and
 * a reader must not be able to tell.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  bootstrapMeta,
  DO_MIGRATIONS,
  ensureFormat,
  ENGINE_FORMAT_VERSION,
  parseDuration,
  runDOName,
  setLegacyLayout,
  tokenDOName,
  type RunId,
  type RunSnapshot,
  type RunTrace,
} from "../src/index";
import { readRun, readSteps } from "./fixtures/run-record";
import { rebuildAtFormat } from "./legacy-run";

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  getState(): Promise<RunSnapshot>;
  logs(): Promise<unknown[]>;
  getTrace(): Promise<RunTrace>;
  advanceClock(ms: number): Promise<void>;
  completeWaitpoint(tokenId: string, resultJson: string, opts?: { delivery?: string }): Promise<boolean | string>;
}

const HOUR = parseDuration("1h");
let seq = 0;

/**
 * What rung 32 moved onto the run's record, with null and absent members
 * dropped: the rung builds its JSON in SQL, which spells an absent member as
 * null.
 */
function movedFields(state: DurableObjectState): Record<string, unknown> {
  const strip = (v: unknown): unknown =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== undefined).map(([k, x]) => [k, strip(x)]))
      : v;
  const r = readRun(state)!;
  const { info, pass, passLease, dispatchLease, attempt, version, duties, pruneAt, indexState, updatedAt } = r;
  return strip({ info, pass, passLease, dispatchLease, attempt, version, duties, pruneAt, indexState, updatedAt }) as Record<
    string,
    unknown
  >;
}

/** Retry a call that may land on an instance a reset just dropped. */
async function settled<T>(call: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 20; i++) {
    try {
      return await call();
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  throw last;
}

async function until(read: () => Promise<RunSnapshot>, ok: (s: RunSnapshot) => boolean, what: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const s = await read();
    if (ok(s)) return s;
    if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("a run stored before format 32", () => {
  for (const format of [25, 31]) {
    it(`parked at format ${format} reads the same after the upgrade, and finishes`, { timeout: 60_000 }, async () => {
      const envName = `upgrade-store${format}-${++seq}`;
      // An object the ladder built: formats before 32 predate lean objects.
      setLegacyLayout(envName, true);
      const runId: RunId = `run_upgrade-${format}-${seq}`;
      const ns = env.RUNMILL;
      const stub = () => ns.get(ns.idFromName(runDOName(envName, runId))) as unknown as RunStub;
      const key = `${envName}:${runId}`;

      // The first attempt fails after step "a"; the second runs a child to
      // completion and parks on an hour's sleep.
      await stub().start({ env: envName, runId, taskId: "upgrade-mix", payload: superjson.stringify({ key }) });
      await stub().advanceClock(2_000);
      const before = await until(
        () => stub().getState(),
        (s) => s.status === "waiting" && s.steps.some((e) => e.kind === "sleep"),
        "the run never parked on its sleep"
      );
      expect(before.attempts?.length).toBe(2);
      expect(before.attempts?.[0]?.error?.message).toBe("first attempt fails");
      // Step "a", the spawn, the child's wait and the sleep.
      expect(before.steps.map((e) => e.kind).sort()).toEqual(["sleep", "step", "step", "token"]);
      expect(before.metadata).toBeDefined();
      const logsBefore = await stub().logs();
      const traceBefore = await stub().getTrace();
      expect(traceBefore.spans.length).toBeGreaterThanOrEqual(4);
      // "past a", once per pass that reached it.
      expect(logsBefore.length).toBe(3);

      // Back to the way an engine at `format` left it, then a fresh instance,
      // so the next call migrates the way a deploy would.
      const rowBefore = await runInDurableObject(stub() as unknown as DurableObjectStub, async (_i, state) => {
        const row = movedFields(state);
        rebuildAtFormat(state, format);
        const at = state.storage.sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value;
        expect(at).toBe(String(format));
        return row;
      });
      expect(Number(rowBefore.pass)).toBe(3);
      await runInDurableObject(stub() as unknown as DurableObjectStub, async (_i, state) => {
        try {
          state.abort("reset to replay the upgrade");
        } catch {
          // abort() throws by design once it has scheduled the reset.
        }
      }).catch(() => {});

      const after = await settled(() => stub().getState());
      expect(after).toEqual(before);
      expect(await stub().logs()).toEqual(logsBefore);
      // The spans an engine before 32 kept in `run_span` read as they did on the memo rows.
      expect(await stub().getTrace()).toEqual(traceBefore);
      // The rung moved the run's bookkeeping back onto its row, as it was,
      // and the engine moved the row and its steps into key-value storage.
      await runInDurableObject(stub() as unknown as DurableObjectStub, async (_i, state) => {
        const sql = state.storage.sql;
        expect(sql.exec(`SELECT value FROM _rm_meta WHERE key = 'format_version'`).one().value).toBe(
          String(ENGINE_FORMAT_VERSION)
        );
        expect(movedFields(state)).toEqual(rowBefore);
        expect(sql.exec(`SELECT COUNT(*) AS n FROM run`).one().n).toBe(0);
        expect(sql.exec(`SELECT COUNT(*) AS n FROM memo`).one().n).toBe(0);
        expect(readSteps(state).map((m) => m.kind).sort()).toEqual(["sleep", "step", "step", "token"]);
        const left = sql
          .exec(`SELECT key FROM _rm_meta WHERE key IN ('pass_count', 'pass_lease', 'dispatch_lease', 'index_stamp', 'index_at')`)
          .toArray();
        expect(left).toEqual([]);
      });

      await stub().advanceClock(HOUR + 1_000);
      const done = await until(() => stub().getState(), (s) => s.status === "completed", "the run never finished");
      expect(superjson.parse(done.output!)).toBe("ab8");
      expect(done.attempts?.map((a) => [a.attempt, a.error?.message])).toEqual([
        [1, "first attempt fails"],
        [2, undefined],
      ]);
      expect((await stub().logs()).length).toBe(logsBefore.length + 2);
    });
  }
});

describe("a token wait stored before format 32", () => {
  it("keeps its registration and the delivery it took through the upgrade", { timeout: 60_000 }, async () => {
    const envName = `upgrade-token-${++seq}`;
    setLegacyLayout(envName, true);
    const runId: RunId = `run_upgrade-token-${seq}`;
    const ns = env.RUNMILL;
    const name = runDOName(envName, runId);
    const stub = () => ns.get(ns.idFromName(name)) as unknown as RunStub;
    const object = () => stub() as unknown as DurableObjectStub;
    const memoOf = () =>
      runInDurableObject(object(), async (_i, state) => {
        const { key, took, tokenReg } = readSteps(state).find((m) => m.kind === "token")!;
        return { key, took, tokenReg };
      });
    /** Rebuild at format 31, check what it kept where, and reset so the next call climbs the ladder. */
    const downAndUp = async (expectMeta: string) => {
      await runInDurableObject(object(), async (_i, state) => {
        rebuildAtFormat(state, 31);
        const keys = state.storage.sql
          .exec(`SELECT key FROM _rm_meta WHERE key LIKE 'token%'`)
          .toArray()
          .map((r) => String(r.key));
        expect(keys.some((k) => k.startsWith(expectMeta))).toBe(true);
      });
      await runInDurableObject(object(), async (_i, state) => {
        try {
          state.abort("reset to replay the upgrade");
        } catch {
          // abort() throws by design once it has scheduled the reset.
        }
      }).catch(() => {});
    };

    // Parked on a token the token object holds a row for.
    const parked = await stub().start({ env: envName, runId, taskId: "approval", payload: superjson.stringify(null) });
    expect(parked.status).toBe("waiting");
    const wait = await memoOf();
    expect(wait.tokenReg).toBe(true);
    await downAndUp("token_reg:");
    const upgraded = await settled(() => stub().getState());
    expect(upgraded.status).toBe("waiting");
    expect(upgraded.steps).toEqual(parked.steps);
    expect(await memoOf()).toEqual(wait);

    // The token object completes it; the registration ends with that write.
    const token = ns.get(ns.idFromName(tokenDOName(envName, "tok-1"))) as unknown as {
      completeTokenById(a: { env: string; key: string; resultJson: string }): Promise<boolean>;
    };
    await token.completeTokenById({ env: envName, key: "tok-1", resultJson: superjson.stringify({ ok: true, by: "upgrade" }) });
    const done = await until(() => stub().getState(), (s) => s.status === "completed", "the run never finished");
    expect(superjson.parse(done.output!)).toBe("approved by upgrade");
    const taken = await memoOf();
    expect(taken.tokenReg).toBeUndefined();
    expect(taken.took).toBeDefined();

    // The delivery it took is still answered as taken after another upgrade.
    await downAndUp("token_took:");
    // An engine call opens the object, which climbs the ladder.
    await settled(() => stub().getState());
    expect(await memoOf()).toEqual(taken);
    expect(
      await settled(() => stub().completeWaitpoint("tok-1", superjson.stringify({ ok: false }), { delivery: String(taken.took) }))
    ).toBe(wait.key);
  });
});

describe("rung 32 on a run that took many deliveries", () => {
  it("moves each taken delivery onto its wait in reads that grow with their number, not its square", async () => {
    const ns = env.RUNMILL;
    const stub = ns.get(ns.idFromName(runDOName(`upgrade-took-${++seq}`, "run_upgrade-took" as RunId)));
    const n = 3_000;
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      ensureFormat(bootstrapMeta(sql), sql, DO_MIGRATIONS, 31);
      sql.exec(
        `INSERT INTO run (id, task_id, status, payload, run_attempts, run_format, created_at, updated_at)
         VALUES ('run_upgrade-took', 'approval', 'waiting', '{}', 0, 1, 1, 1)`
      );
      for (let i = 0; i < n; i++) {
        sql.exec(
          `INSERT INTO memo (key, id, kind, seq, status, attempts, token_id, created_at)
           VALUES (?, 'approval', 'token', ?, 'completed', 1, 'tok', 1)`,
          `wait-${i}`,
          i
        );
        sql.exec(`INSERT INTO _rm_meta (key, value) VALUES (?, ?)`, `token_took:delivery-${i}`, `wait-${i}`);
      }
      // Count what the rung reads, statement by statement.
      const cursors: Array<{ rowsRead: number }> = [];
      const counted = new Proxy(sql, {
        get(target, prop) {
          if (prop === "exec") {
            return (query: string, ...bindings: SqlStorageValue[]) => {
              const cursor = target.exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      ensureFormat(bootstrapMeta(counted), counted, DO_MIGRATIONS);
      const read = cursors.reduce((total, c) => total + c.rowsRead, 0);
      // A few reads of each delivery and each wait; the square would be millions.
      expect(read).toBeLessThan(20 * n);
      expect(sql.exec(`SELECT took FROM memo WHERE key = 'wait-1234'`).one().took).toBe("delivery-1234");
      expect(sql.exec(`SELECT COUNT(*) AS c FROM memo WHERE took IS NOT NULL`).one().c).toBe(n);
      expect(sql.exec(`SELECT COUNT(*) AS c FROM _rm_meta WHERE key LIKE 'token_took:%'`).one().c).toBe(0);
    });
  });
});
