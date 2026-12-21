/**
 * Row-write budget for a simple run: five `step.do` steps, counted on every
 * object the run touches (run, queue shard, index shard, queue directory) with
 * the cursor counters Cloudflare bills by, plus one row per `setAlarm`.
 *
 * The budgets are today's measured numbers. They are ceilings, not targets:
 * lower each one to the new measurement as cuts land, so a change that adds
 * writes back fails here. `write-costs.test.ts` prints where the rows go.
 *
 * The last block holds every scenario of the cost ledger (`ledger/`) to the
 * rows written and Durable Object requests in `ledger/budget.json`, counted
 * on every object as Cloudflare bills them: no row for an alarm, and the
 * depth sample apart. `bun run ledger:budget` rewrites that file from a
 * measurement; `bun run ledger:compare` shows what a change costs.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setRunRowCheck } from "../src/index";
import {
  bulkCancelOf,
  bulkTicksOf,
  tokenWaitEnds,
  appResidentTokenWait,
  appSteps,
  busyScenarios,
  depthRows,
  formatMeasurement,
  phaseOf,
  pricePerRun,
  scenarios,
  sequentialChildren,
  total,
  wakeOfSteps,
} from "./meter-scenarios";
import { meter, type MeterRow } from "./meter";
import { backlogName, ledgerNs, measureLedger } from "./ledger/ledger";
import { cheaper, keyOf, type Ledger } from "./ledger/report";
import ledgerBudget from "./ledger/budget.json";

const groupBy = (rows: MeterRow[]) => {
  const m = new Map<string, number>();
  for (const r of rows) if (r.written > 0) m.set(`${r.table}:${r.kind}`, (m.get(`${r.table}:${r.kind}`) ?? 0) + r.written);
  return m;
};
import { ROLE_TABLES } from "../src/do/layout";

/**
 * A second run on a queue shard and index shard an earlier run created. Lower as cuts land.
 * Measured 16, or 17 when the run's dispatch opens a new queue depth bucket
 * (one `queue_depth` row, by the clock); the first run always opens one.
 */
const WARM_BUDGET = 17;
/**
 * The first run in an environment: every object it touches is created. Lower as cuts land.
 * Measured 58, or 59 when the clock opens a second queue depth bucket while it runs:
 * 7 of them are the index directory's (its schema, when it opened, and the
 * index object's entry), which a new index object joins once (issue #61).
 */
const COLD_BUDGET = 59;

/**
 * Rows the run object itself writes, alarms included. Lower as cuts land. A
 * 5-step run: the start with its first pass open (1), which is also the
 * object's format and name, one key per step (5), the settle (1), the duty
 * list's last write (1) and two alarms. The record and steps are key-value
 * entries, a row each, in no table of their own (see `run-store.ts`).
 */
const RUN_OBJECT_BUDGET = { fiveSteps: 10, perStep: 1, trivial: 5 };

/**
 * Rows the run object writes for a run that parks once and resumes, schema and
 * alarms included. A token wait keeps the delivery it took and whether the
 * token object holds it on the wait's own memo row, so it costs no more than
 * a sleep.
 */
const PARKED_RUN_BUDGET = { sleep: 12, token: 10 };


/**
 * Memo rows a parent writes for each further child it awaits in turn: the
 * spawn's step and the child's wait, the wait's completion, and the pass
 * that sees it closing its span. Every pass re-persists each child wait
 * created ahead of its await, and that write must cost nothing when it
 * changes nothing, or the cost grows with the square of the children.
 */
const MEMO_ROWS_PER_SEQUENTIAL_CHILD = 4;

/**
 * Reads of the run record a wake may make: one per call into the object, as
 * the object keeps its copy in step with what it writes.
 */
const WAKE_RUN_ROW_READS = 12;

/**
 * Rows a warm run writes to each shared object outside the run object, by
 * scenario: the queue shard, the index shard, a tag object, the schedule.
 * Setting an alarm counts as a row. The queue's depth sample is left out: it
 * is a row per minute the queue is active, whatever the runs, so a run that
 * happens to open a new minute writes one more (see `QUEUE_DEPTH_SAMPLE_MS`).
 * Lower as cuts land.
 *
 * An index or tag object writes one row per status write of a run (its
 * `index_run` row, in place), and a scheduled run's first write one more,
 * its entry in `index_run_schedule`.
 *
 * The warm run starts on an idle queue (`warmIndexShards` fires the warm-up's
 * alarm first), so each queue figure includes the alarm the run arms for its
 * own lost-dispatch check. Before December 2026 the warm-up's alarm was
 * often still armed and covered it, and whether it did was a race (#36).
 */
const SHARED_BUDGET: Record<string, Record<string, number>> = {
  // Stored executing (the item and its lease entry), deleted when it settles.
  "trivial run": { queue: 4, index: 2 },
  "5 steps": { queue: 4, index: 2 },
  // Parked on the queue for the sleep, and back.
  "wait.for sleep": { queue: 8, index: 3 },
  "token wait": { queue: 8, index: 3 },
  // Two runs, the parent parked while the child runs.
  triggerAndWait: { queue: 14, index: 5 },
  // Two tags.
  "tags + metadata": { queue: 4, index: 2, tag: 4 },
  "schedule tick": { queue: 6, index: 3, schedule: 2 },
  // A caller's idempotency key (its row and expiry entry) and a concurrency key.
  "keyed run": { queue: 7, index: 2 },
  // Waits on the queue (its item in the line) until the alarm admits it.
  "delayed run": { queue: 7, index: 2 },
  "rate-limited queue": { queue: 5, index: 2 },
  // Waits while the queue is paused, and is admitted when it resumes.
  "paused queue": { queue: 8, index: 2 },
  // Two runs on a one-slot queue on the default lane, enqueued together:
  // neither starts as it is stored. Each is stored waiting, in the line (2),
  // admitted into the lease index (2) and deleted (1); the dispatch that
  // admits them sets the shard's alarm.
  "waits for a slot": { queue: 11, index: 4 },
  // A parent and the three children it awaits, admitted as they are enqueued.
  batch: { queue: 24, index: 9 },
  "bulk replay": { queue: 4, index: 2 },
};

/**
 * Rows a bulk action writes to its own object while it acts: two a target (its
 * member row and that row's entry in the state index) and, per tick, the one
 * write that adds the tick's outcomes to the counters and the alarm that
 * brings the next tick, plus the status write that completes it.
 */
const BULK_ACT_BUDGET = { perTarget: 2, perTick: 2, completion: 1 };

/**
 * Rows a bulk tick reads on the action's own object, at the default chunk of
 * 100, whatever the action's size: the chunk's members, one row for each
 * outcome written and each abort check, and the record. The first tick an
 * instance runs and the last are not held to it, as they recount.
 */
const BULK_TICK_READ_BUDGET = 310;

/**
 * Rows a run's park and resume write to its queue shard, warm: the parked
 * item and its index entry, then the item executing again with its lease
 * entry.
 */
const PARK_RESUME_BUDGET: Record<string, number> = {
  "wait.for sleep": 4,
  "token wait": 4,
};

/**
 * Rows a run writes to each object, by role, on a busy queue: it waits
 * behind runs that execute on its lane, or executes beside them (see
 * `busyScenarios`). Its own rows, and its share of the rows that name no
 * run, the depth sample among them. Unlike the budgets above, setting an
 * alarm is not counted (see `pricePerRun`): Cloudflare bills none for it.
 * Lower as cuts land.
 *
 * On the default lane a run that waits writes 5 rows of its own to the
 * queue: stored in the line (2), admitted into the lease index (2), deleted
 * (1). A keyed lane's run also moves its lane's record, which counts the
 * lane's executing runs and indexes them, on admission and on finish.
 * Measured: 5.5, 11.3, 10.53, 9.77 and 7.5 queue rows.
 *
 * `depth` bounds the depth sample's rows in the whole scenario on their
 * own: a few per minute however many runs pass, where writing on every
 * reading that raised the peak wrote about one per run. Measured 6, 6, 17,
 * 9 and 3, one or two more when a minute turns during the scenario.
 */
const BUSY_BUDGET: Record<string, Record<string, number>> = {
  "busy: behind a backlog": { queue: 6, run: 3, index: 2, depth: 8 },
  "busy: keyed, behind a backlog": { queue: 12, run: 3, index: 2, depth: 8 },
  "busy: many keyed lanes": { queue: 11, run: 3, index: 2, depth: 24 },
  "busy: mixed lanes": { queue: 10.5, run: 3, index: 2, depth: 12 },
  "busy: sleeping, overlapped": { queue: 8, run: 9, index: 3, depth: 5 },
};

/**
 * Rows a new object of each role writes to create its storage and record its
 * identity: its eager tables and their indexes, and the format row, which
 * carries the object's identity. A lazy table, created when first written, is
 * not part of it.
 */
const NEW_OBJECT_BUDGET: Record<string, number> = {
  // A run object creates nothing: its first write is its run (see
  // `RUN_KEY`), and it is checked to write no row of creation below.
  queue: 23,
  index: 6,
  queuedir: 5,
  indexdir: 5,
  token: 3,
  tokendir: 5,
  tag: 6,
  schedule: 3,
  alert: 15,
  schedowner: 8,
  schedshard: 8,
};

// The run record check (see `setup-checks.ts`) reads the record again on every use,
// and this file counts reads as a deployment makes them.
beforeAll(() => setRunRowCheck(false));
afterAll(() => setRunRowCheck(true));

describe("row-write budget", () => {
  it("a 5-step run stays within its rows-written budget", async () => {
    const [cold, warm] = await scenarios["5 steps"]!();
    const coldRows = total(cold!.rows).written;
    const warmRows = total(warm!.rows).written;
    const report = `\n${formatMeasurement(cold!)}\n\n${formatMeasurement(warm!)}`;
    expect(warmRows, `warm 5-step run wrote ${warmRows} rows${report}`).toBeLessThanOrEqual(WARM_BUDGET);
    expect(coldRows, `cold 5-step run wrote ${coldRows} rows${report}`).toBeLessThanOrEqual(COLD_BUDGET);
  });

  it("a run object writes one row per step on top of what a run needs to exist", async () => {
    const runRows = (rows: MeterRow[]) => total(rows, (r) => r.role === "run").written;
    const warm = async (name: string) => {
      const [, m] = await scenarios[name]!();
      return { rows: runRows(m!.rows), report: formatMeasurement(m!) };
    };
    const trivial = await warm("trivial run");
    const five = await warm("5 steps");
    const ten = await warm("10 steps");
    expect(trivial.rows, `a run with no steps wrote ${trivial.rows} rows to its object\n${trivial.report}`).toBeLessThanOrEqual(
      RUN_OBJECT_BUDGET.trivial
    );
    expect(five.rows, `a 5-step run wrote ${five.rows} rows to its object\n${five.report}`).toBeLessThanOrEqual(
      RUN_OBJECT_BUDGET.fiveSteps
    );
    const perStep = (ten.rows - five.rows) / 5;
    expect(perStep, `each step past five cost ${perStep} rows\n${ten.report}`).toBeLessThanOrEqual(RUN_OBJECT_BUDGET.perStep);
  });

  it("a run that parks on a sleep or a token writes no row beyond its wait to its object", async () => {
    for (const [name, budget] of [
      ["wait.for sleep", PARKED_RUN_BUDGET.sleep],
      ["token wait", PARKED_RUN_BUDGET.token],
    ] as const) {
      const [, m] = await scenarios[name]!();
      const rows = total(m!.rows, (r) => r.role === "run").written;
      expect(rows, `${name} wrote ${rows} rows to its run object\n${formatMeasurement(m!)}`).toBeLessThanOrEqual(budget);
    }
  });

  it("a wake reads each step only as often as the replay does, and the run row a few times", { timeout: 120_000 }, async () => {
    // The wake replays every step (`#replayMemo`) and three more places read
    // the whole memo. Nothing else may scan it on the
    // ordinary path: not a run that never parked on a token looking for
    // registrations, not the span numbering of a fresh instance.
    const n = 200;
    const rows = await wakeOfSteps(n);
    const memoRead = total(rows, (r) => r.table === "memo").read;
    const runSelects = rows.filter((r) => (r.kind === "SELECT" || r.kind === "get") && r.table === "run").length;
    expect(memoRead, `a wake of ${n} steps read ${memoRead} memo rows`).toBeLessThanOrEqual(4 * (n + 1) + 10);
    expect(runSelects, `a wake read the run row ${runSelects} times`).toBeLessThanOrEqual(WAKE_RUN_ROW_READS);
  });

  it("a parent awaiting children in turn writes the same memo rows for each further child", { timeout: 180_000 }, async () => {
    const memoRows = async (n: number) => total(await sequentialChildren(n), (r) => r.table === "memo").written;
    const four = await memoRows(4);
    const eight = await memoRows(8);
    const perChild = (eight - four) / 4;
    expect(perChild, `4 children wrote ${four} memo rows, 8 wrote ${eight}`).toBeLessThanOrEqual(MEMO_ROWS_PER_SEQUENTIAL_CHILD);
  });

  it("an app writes one memo row per step, as an in-process run does", { timeout: 120_000 }, async () => {
    const memoRows = async (n: number) => total(await appSteps(n), (r) => r.table === "memo").written;
    const five = await memoRows(5);
    const fifteen = await memoRows(15);
    const perStep = (fifteen - five) / 10;
    expect(perStep, `5 steps wrote ${five} memo rows, 15 wrote ${fifteen}`).toBeLessThanOrEqual(RUN_OBJECT_BUDGET.perStep);
  });

  it("an app pass resident in a token wait writes its record once for the wait", { timeout: 60_000 }, async () => {
    const rows = await appResidentTokenWait();
    const records = rows.filter((r) => r.table === "run" && r.kind === "put");
    const changes = records.map((r) => {
      const keys = new Set([...Object.keys(r.before ?? {}), ...Object.keys(r.after ?? {})]);
      return [...keys].filter((k) => JSON.stringify(r.before?.[k]) !== JSON.stringify(r.after?.[k])).sort();
    });
    const report = changes.map((c, i) => `${records[i]!.before?.status} -> ${records[i]!.after?.status}: ${c.join(",")}`).join("\n");
    // The wait goes on the record with the status that says the run waits.
    const waits = changes.findIndex((c) => c.includes("regs"));
    expect(records[waits]?.after?.status, report).toBe("waiting");
    expect(records[waits]?.before?.status, report).toBe("running");
    // No record write is the wait's alone. Measured: 7 record writes in all
    // (the start; the pass's opening and its version; the waiting status
    // with the wait; the wake, which ends the wait with the running status;
    // the settle; the duty list's last write).
    expect(changes.filter((c) => c.length === 1 && c[0] === "regs"), report).toEqual([]);
    // The resident pass took the token: no second pass opened.
    expect(records.filter((r) => r.before?.pass !== undefined && r.after?.pass !== r.before?.pass), report).toEqual([]);
  });

  it("a token wait that ends without its token writes its step once", { timeout: 60_000 }, async () => {
    // The wait is written when it is made, and once more when it times out;
    // a cancel leaves it as it was. Its end on the token object is the token
    // object's write, not the step's.
    for (const [how, steps] of [["timeout", 2], ["cancel", 1]] as const) {
      const rows = await tokenWaitEnds(how);
      const report = JSON.stringify(Object.fromEntries(groupBy(rows)));
      expect(total(rows, (r) => r.table === "memo").written, `${how}: ${report}`).toBe(steps);
    }
  });

  it("a warm run writes to each shared object within budget", async () => {
    const seen: Record<string, Record<string, number>> = {};
    for (const [name, budgets] of Object.entries(SHARED_BUDGET)) {
      // By temperature: the schedule scenario puts its configure call first.
      const warm = (await scenarios[name]!()).find((m) => m.scenario === name && m.temp === "warm");
      const rows = warm!.rows.filter((r) => r.table !== "queue_depth");
      seen[name] = {};
      for (const [role, budget] of Object.entries(budgets)) {
        const written = total(rows, (r) => r.role === role).written;
        seen[name][role] = written;
        expect(written, `${name}: the warm run wrote ${written} rows to its ${role} object\n${formatMeasurement(warm!)}`)
          .toBeLessThanOrEqual(budget);
      }
    }
    // Printed so a cut can lower the budgets to what it measures.
    console.log(`warm rows on shared objects, each alarm set counted as a row: ${JSON.stringify(seen)}`);
  });

  it("a bulk action writes two rows per target it acts on, and a few per tick", { timeout: 60_000 }, async () => {
    // 150 targets at the default 100 a tick is two ticks.
    const targets = 150;
    const ticks = 2;
    const rows = (await bulkCancelOf(targets)).filter((r) => r.role === "bulk" && r.entry === "alarm");
    const written = total(rows).written;
    const report = JSON.stringify(Object.fromEntries(groupBy(rows)));
    expect(written, `acting on ${targets} targets wrote ${written} rows to the action: ${report}`).toBeLessThanOrEqual(
      BULK_ACT_BUDGET.perTarget * targets + BULK_ACT_BUDGET.perTick * ticks + BULK_ACT_BUDGET.completion
    );
  });

  it("a bulk action's tick reads a few hundred rows however large the action", { timeout: 180_000 }, async () => {
    // 10,000 targets at 100 a tick is 100 ticks. The first tick an instance
    // runs and the one that completes the action recount the members, which
    // reads every one of them; every tick between reads its chunk and a fixed
    // handful besides.
    const rows = (await bulkTicksOf(10_000)).filter((r) => r.role === "bulk" && r.entry === "alarm");
    const perTick = new Map<number, number>();
    for (const r of rows) perTick.set(r.entryId, (perTick.get(r.entryId) ?? 0) + r.read);
    const ticks = [...perTick.entries()].sort((a, b) => a[0] - b[0]).map(([, read]) => read);
    expect(ticks.length).toBeGreaterThanOrEqual(100);
    const between = ticks.slice(1, -1);
    console.log(`bulk rows read per tick at 10,000 members: first ${ticks[0]}, between ${Math.min(...between)}..${Math.max(...between)}, last ${ticks.at(-1)}`);
    expect(Math.max(...between), `rows read per tick: ${JSON.stringify(ticks)}`).toBeLessThanOrEqual(BULK_TICK_READ_BUDGET);
  });

  it("a park and resume write to the queue within budget", async () => {
    for (const [name, budget] of Object.entries(PARK_RESUME_BUDGET)) {
      const warm = (await scenarios[name]!()).find((m) => m.temp === "warm")!;
      const dutyEntered = new Set<number>();
      const rows = warm.rows.filter(
        (r) => r.role === "queue" && ["park", "resume"].includes(phaseOf(r, dutyEntered))
      );
      const written = total(rows).written;
      expect(written, `${name}: park and resume wrote ${written} queue rows\n${formatMeasurement(warm)}`).toBeLessThanOrEqual(budget);
    }
  });

  it("a run on a busy queue writes to each object within budget", { timeout: 300_000 }, async () => {
    const seen: Record<string, Record<string, number>> = {};
    for (const [name, { depth, ...budgets }] of Object.entries(BUSY_BUDGET)) {
      const m = await busyScenarios[name]!();
      const price = pricePerRun(m);
      seen[name] = { ...Object.fromEntries(price), depth: depthRows(m) };
      // Soft, so one run reports every scenario over its budget rather than
      // stopping at the first.
      for (const [role, budget] of Object.entries(budgets)) {
        const rows = price.get(role) ?? 0;
        expect.soft(rows, `${name}: a run wrote ${rows} rows to its ${role} object\n${formatMeasurement(m)}`).toBeLessThanOrEqual(budget);
      }
      expect.soft(depthRows(m), `${name}: the depth sample wrote ${depthRows(m)} rows\n${formatMeasurement(m)}`).toBeLessThanOrEqual(depth!);
    }
    // Printed so a cut can lower the budgets to what it measures.
    console.log(`rows per run on a busy queue, alarms not counted: ${JSON.stringify(seen)}`);
  });

  it("a new object of each role writes its schema and identity within budget", async () => {
    // A lazy table is created when first written, not with the object.
    const lazy = new Set<string>(Object.values(ROLE_TABLES).flatMap((t) => [...t.lazy]));
    const creation = (r: MeterRow) => r.schema && !lazy.has(r.table);
    const worst = new Map<string, number>();
    // A 5-step run creates a run, a queue shard, an index shard and the
    // queue directory; a token wait a token; two tags two tag objects; a
    // schedule's configuration (the first measurement of its scenario) the
    // schedule, the alert hub and two directories.
    for (const name of ["5 steps", "token wait", "tags + metadata", "schedule tick"]) {
      const [cold] = await scenarios[name]!();
      const byObject = new Map<string, { role: string; rows: number }>();
      for (const r of cold!.rows) {
        if (!creation(r)) continue;
        const o = byObject.get(r.obj) ?? { role: r.role, rows: 0 };
        o.rows += r.written;
        byObject.set(r.obj, o);
      }
      for (const { role, rows } of byObject.values()) worst.set(role, Math.max(worst.get(role) ?? 0, rows));
    }
    expect(worst.get("run"), "a new run object wrote rows of schema or identity").toBeUndefined();
    for (const [role, budget] of Object.entries(NEW_OBJECT_BUDGET)) {
      const rows = worst.get(role);
      expect(rows, `no new ${role} object was measured`).toBeDefined();
      expect(rows, `a new ${role} object wrote ${rows} rows of schema and identity`).toBeLessThanOrEqual(budget);
    }
    // Printed so a cut can lower the budgets to what it measures.
    console.log(`new object schema + identity rows: ${JSON.stringify(Object.fromEntries(worst))}`);
  });
});

describe("cost ledger budget", () => {
  it("every ledger scenario stays within its rows written and requests, on every object", { timeout: 600_000 }, async () => {
    const budgets: Record<string, { rowsWritten: number; requests: number }> = ledgerBudget.budgets;
    const ns = ledgerNs(env);
    // Rows written and requests do not depend on the clock minute, so the
    // scenarios start at once rather than at the top of a minute.
    let ledger: Ledger = await measureLedger(ns, { aligned: false });
    const over = () =>
      ledger.scenarios.filter((s) => {
        const b = budgets[keyOf(s)];
        return b !== undefined && (s.total.rowsWritten > b.rowsWritten || s.total.requests > b.requests);
      });
    // A timer racing the work it backs up can add a request (see `cheaper`):
    // a scenario over budget is measured again before it fails.
    for (let i = 0; i < 2 && over().length > 0; i++) {
      const names = new Set(over().map((s) => s.scenario));
      ledger = cheaper(ledger, await measureLedger(ns, { aligned: false, only: (n) => names.has(n) }));
    }
    expect(ledger.scenarios.map(keyOf).sort(), "every ledger scenario has a budget").toEqual(Object.keys(budgets).sort());
    const under: string[] = [];
    for (const s of ledger.scenarios) {
      const b = budgets[keyOf(s)]!;
      const roles = Object.entries(s.byRole)
        .map(([role, c]) => `${role}: ${c.rowsWritten} rows, ${c.requests} requests (${JSON.stringify(c.requestsByMethod)})`)
        .join("\n  ");
      expect.soft(s.total.rowsWritten, `${keyOf(s)} wrote ${s.total.rowsWritten} rows\n  ${roles}`).toBeLessThanOrEqual(b.rowsWritten);
      expect.soft(s.total.requests, `${keyOf(s)} made ${s.total.requests} requests\n  ${roles}`).toBeLessThanOrEqual(b.requests);
      // Budgets are kept to the hundredth, rounded up (see `budget` in `ledger/cli.ts`).
      const up = (n: number) => Math.ceil(n * 100 - 1e-9) / 100;
      if (up(s.total.rowsWritten) < b.rowsWritten || up(s.total.requests) < b.requests) {
        under.push(`${keyOf(s)}: ${s.total.rowsWritten} rows, ${s.total.requests} requests`);
      }
    }
    // Printed so a cut can lower the budgets (`bun run ledger:budget`).
    if (under.length) console.log(`under the ledger budget, lower it:\n${under.join("\n")}`);

    // A run's cost on its queue shard does not grow with what the shard
    // holds: the same rows written and requests behind 1,000 and 10,000
    // pending items as behind none, and fewer extra rows read per run than
    // the backlog holds, so no run scans it. (The shard counts its backlog
    // on a pace of about a row a millisecond, which a slow trickle of runs
    // sees as reads; see `#paced`.)
    const queueOf = (backlog: number) => ledger.scenarios.find((s) => s.scenario === backlogName(backlog))!.byRole.queue!;
    const none = queueOf(0);
    for (const backlog of [1_000, 10_000]) {
      const q = queueOf(backlog);
      expect.soft(q.rowsWritten, `queue rows written per run behind ${backlog} pending`).toBe(none.rowsWritten);
      expect.soft(q.requests, `queue requests per run behind ${backlog} pending`).toBe(none.requests);
      expect.soft(q.rowsRead - none.rowsRead, `extra queue rows read per run behind ${backlog} pending`).toBeLessThan(backlog);
    }
  });
});

describe("the meter", () => {
  // The engine keeps a few counters with the asynchronous `put` and
  // `delete` (the alarm's refusal backoff, see `FORMAT_RETRY_KEY`), and a
  // budget that missed them would pass a change that adds such writes.
  it("counts an asynchronous key-value write as a row a key", async () => {
    const id = env.RUNMILL_METER.idFromName("meter-async-kv");
    await runInDurableObject(env.RUNMILL_METER.get(id), async (_i, state) => {
      await state.storage.put("one", 1);
      await state.storage.put({ two: 2, three: 3 });
      await state.storage.delete(["one", "two"]);
      await state.storage.delete("three");
    });
    const rows = meter.events.filter((e) => e.obj === id.toString() && e.sql.startsWith("async "));
    expect(rows.map((e) => [e.sql, e.kv?.written])).toEqual([
      ["async put one", 1],
      ["async put two", 1],
      ["async put three", 1],
      ["async delete one", 1],
      ["async delete two", 1],
      ["async delete three", 1],
    ]);
  });
});
