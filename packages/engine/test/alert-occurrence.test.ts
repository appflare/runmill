/**
 * The hub's occurrence keys. A `run.failed` alert carries the key
 * `run.failed:<runId>`, and the hub refuses a repeat of a key it delivered, so
 * a run that retries its alert after a lost reply does not page twice.
 *
 * The key must mean "delivered", never "about to be delivered": a hub reset
 * while the send is out (any deploy) fails the run's call, the run retries,
 * and a key recorded before the send turned that retry into a repeat, so
 * nobody was told. These tests reset the hub mid-send and check the retry
 * still delivers, that a channel which already took it is not sent it again,
 * and that expiring the keys reads a bounded batch from the hub's alarm.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { alertDOName, newRunId, type AlertEvent } from "../src/index";
import { alertGate } from "./fixtures/worker";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_ALERT: DurableObjectNamespace;
  }
}

interface AlertHubStub {
  notifyAlert(args: { env: string; event: AlertEvent }): Promise<void>;
  advanceClock(ms: number): Promise<void>;
}

const ns = () => env.RUNMILL_ALERT;
const hubStub = (envName: string) =>
  ns().get(ns().idFromName(alertDOName(envName))) as unknown as AlertHubStub;

const failed = (runId = newRunId()): AlertEvent => ({
  type: "run.failed",
  taskId: "always-broken",
  runId,
  queue: "q",
  error: { name: "Error", message: "boom" },
  at: Date.now(),
});

let seq = 0;
const sent = () => alertGate.sent.map((s) => s.channel);

/** Arm the gate for `envName`, holding the next send on `channel` until reset. */
function holdNext(envName: string, channel: string): Promise<void> {
  alertGate.env = envName;
  alertGate.sent = [];
  return new Promise<void>((entered) => {
    alertGate.hold = { channel, until: new Promise<void>(() => {}), entered };
  });
}

async function resetHub(envName: string): Promise<void> {
  await runInDurableObject(hubStub(envName) as unknown as DurableObjectStub, async (_i, state) => {
    state.abort("deploy");
  }).catch(() => {});
}

afterEach(() => {
  alertGate.env = undefined;
  alertGate.hold = undefined;
  alertGate.sent = [];
});

describe("alert occurrence keys", () => {
  it("a hub reset while the only send is out does not turn the retry into a repeat", async () => {
    const envName = `occ-reset-${++seq}`;
    const event = failed();
    const entered = holdNext(envName, "gate1");
    const first = hubStub(envName).notifyAlert({ env: envName, event });
    await entered;
    await resetHub(envName);
    await expect(first).rejects.toThrow();

    // The sender's retry, against a fresh hub instance.
    await hubStub(envName).notifyAlert({ env: envName, event });
    expect(sent()).toEqual(["gate1", "gate2"]);

    // Delivered now, so a further retry is a repeat.
    await hubStub(envName).notifyAlert({ env: envName, event });
    expect(sent()).toEqual(["gate1", "gate2"]);
  });

  it("a channel that took the alert before the reset is not sent it again", async () => {
    const envName = `occ-partial-${++seq}`;
    const event = failed();
    const entered = holdNext(envName, "gate2");
    const first = hubStub(envName).notifyAlert({ env: envName, event });
    await entered;
    expect(sent()).toEqual(["gate1"]);
    await resetHub(envName);
    await expect(first).rejects.toThrow();

    await hubStub(envName).notifyAlert({ env: envName, event });
    expect(sent()).toEqual(["gate1", "gate2"]);
  });

  it("concurrent sends of one occurrence deliver once", async () => {
    const envName = `occ-overlap-${++seq}`;
    alertGate.env = envName;
    const event = failed();
    const hub = hubStub(envName);
    await Promise.all([
      hub.notifyAlert({ env: envName, event }),
      hub.notifyAlert({ env: envName, event }),
      hub.notifyAlert({ env: envName, event }),
    ]);
    expect(sent()).toEqual(["gate1", "gate2"]);
  });

  it("arms key expiry on a whole minute, so keys delivered within one minute expire on one alarm", async () => {
    const envName = `occ-minute-${++seq}`;
    const hub = hubStub(envName);
    const stub = hub as unknown as DurableObjectStub;
    await hub.notifyAlert({ env: envName, event: failed() });
    // Keys delivered a second apart, all expiring inside the minute that
    // ends at `minute`, a couple of minutes from now.
    const minute = (Math.floor(Date.now() / 60_000) + 3) * 60_000;
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      for (let k = 1; k <= 30; k++) {
        const occ = `run.failed:minute-${k}`;
        const at = minute - 60_000 + k * 1_000 - 3_600_000;
        sql.exec(`INSERT INTO _rm_meta (key, value) VALUES (?, ?)`, `alert_seen:${occ}`, JSON.stringify({ at, done: true }));
        sql.exec(`INSERT INTO _rm_meta (key, value) VALUES (?, '')`, `alert_seen_at:${String(at).padStart(15, "0")}:${occ}`);
      }
      // The fixture's throttled rule opened a digest window; let it be due.
      sql.exec(`UPDATE alert_group SET digest_at = 0`);
    });
    // The hub's alarm closes that window and re-arms for the oldest key.
    await runDurableObjectAlarm(stub);
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(alarm).toBe(minute);
  });

  it("expiring keys reads a bounded batch per alarm, not every key on each alert", async () => {
    const envName = `occ-sweep-${++seq}`;
    const hub = hubStub(envName);
    const stub = hub as unknown as DurableObjectStub;
    // Adopt the hub, then store 5,000 delivered keys directly, all old.
    await hub.notifyAlert({ env: envName, event: failed() });
    const total = 5_000;
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      state.storage.transactionSync(() => {
        for (let i = 0; i < total; i++) {
          const occ = `run.failed:filler-${String(i).padStart(5, "0")}`;
          const at = Date.now() - 2 * 3_600_000;
          sql.exec(
            `INSERT INTO _rm_meta (key, value) VALUES (?, ?)`,
            `alert_seen:${occ}`,
            JSON.stringify({ at, done: true })
          );
          sql.exec(
            `INSERT INTO _rm_meta (key, value) VALUES (?, '')`,
            `alert_seen_at:${String(at).padStart(15, "0")}:${occ}`
          );
        }
      });
    });
    /** Rows read while `fn` runs: in all, and by the costliest single statement. */
    const watch = async (fn: () => Promise<unknown>): Promise<{ total: number; worst: number }> => {
      await runInDurableObject(stub, async (_i, state) => {
        const sql = state.storage.sql as any;
        if (!sql.__orig) {
          sql.__orig = sql.exec;
          sql.exec = function (...args: unknown[]) {
            const cursor = sql.__orig.apply(sql, args);
            sql.__cursors.push(cursor);
            return cursor;
          };
        }
        sql.__cursors = [];
      });
      await fn();
      return runInDurableObject(stub, async (_i, state) => {
        const sql = state.storage.sql as any;
        let total = 0;
        let worst = 0;
        for (const c of sql.__cursors) {
          total += c.rowsRead;
          worst = Math.max(worst, c.rowsRead);
        }
        sql.__cursors = [];
        return { total, worst };
      });
    };
    // A later alert reads a few rows, whatever is stored.
    const alertReads = await watch(() => hub.notifyAlert({ env: envName, event: failed() }));
    expect(alertReads.total).toBeLessThan(50);

    // The hub's alarm expires them a batch at a time until none are left.
    const left = async () =>
      runInDurableObject(stub, async (_i, state) => {
        const sql = (state.storage.sql as any).__orig ?? state.storage.sql.exec;
        return Number(
          sql
            .call(
              state.storage.sql,
              `SELECT COUNT(*) AS n FROM _rm_meta WHERE key LIKE 'alert_seen%filler%'`
            )
            .toArray()[0].n
        );
      });
    expect(await left()).toBe(total * 2);
    // The alarm re-arms itself at once after a full batch, so it may also run
    // on its own between these calls; what is read in all is the same.
    let read = 0;
    let worst = 0;
    for (let i = 0; i < 40 && (await left()) > 0; i++) {
      const cost = await watch(() => runDurableObjectAlarm(stub));
      read += cost.total;
      worst = Math.max(worst, cost.worst);
    }
    expect(await left()).toBe(0);
    // No statement reads more than a batch (500 keys), and the whole drain
    // reads a few rows per key, not the table once per batch.
    expect(worst).toBeLessThanOrEqual(1_000);
    expect(read).toBeLessThan(3 * 2 * total);
  });
});
