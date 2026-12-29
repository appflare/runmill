/**
 * The audit log (`${env}:audit:hub`), and what a run records of who started,
 * canceled and completed it (design §8).
 *
 * The log appends entries in order and lists them newest first, filtered and
 * paged by `seq`. Age is the only reason an entry goes: a daily alarm prunes
 * those past retention, oldest first. At its cap the log refuses new entries
 * rather than evict any, and raises `audit.full` once each time it fills.
 *
 * The run-side fields ride on writes the run already makes: `initiator` on
 * its queue item and record, `canceledBy` on its status write, and
 * `completedBy` on the wait a token completion settles.
 *
 * The destroy walk's wipe of the log, and its keeping it on a deployment's
 * own environment, is in destroy-environment.test.ts.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  AUDIT_DEFAULT_RETENTION_MS,
  auditDOName,
  authDOName,
  cancelByActor,
  queueDOName,
  runDOName,
  storedInitiatorText,
  tokenDOName,
  type AuditActor,
  type AuditAppendResult,
  type AuditEntryInput,
  type AuditPage,
  type AuditQuery,
  type RunId,
  type RunSnapshot,
} from "../src/index";
import { alertDeliveries } from "./fixtures/worker";
import { meter } from "./meter";
import { setCoupledWriteInjector } from "../src/test-hooks";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_ALERT: DurableObjectNamespace;
    RUNMILL_METER: DurableObjectNamespace;
  }
}

interface AuditStub {
  auditAppend(args: {
    env: string;
    entries: AuditEntryInput[];
    retentionMs: number;
    maxEntries: number;
  }): Promise<AuditAppendResult>;
  auditList(args: { env: string; query: AuditQuery }): Promise<AuditPage>;
}

const DAY = 86_400_000;
let n = 0;
const freshEnv = () => `audit-${Date.now()}-${n++}`;
const hub = (ns: DurableObjectNamespace, e: string) => ns.get(ns.idFromName(auditDOName(e))) as unknown as AuditStub;

const alice: AuditActor = { id: "jwt:https://acme.cloudflareaccess.com#alice", name: "alice@example.com", source: "session", role: "operator", login: "jwt", session: "s_1" };
const ci: AuditActor = { id: "key:k_ci", name: "ci", source: "key", role: "operator" };

const entry = (action: string, target: string, at = Date.now(), actor: AuditActor = alice): AuditEntryInput => ({
  at,
  actor,
  action,
  target: { kind: target.split(":")[0]!, id: target.slice(target.indexOf(":") + 1) },
});

const append = (stub: AuditStub, e: string, entries: AuditEntryInput[], maxEntries = 1_000_000) =>
  stub.auditAppend({ env: e, entries, retentionMs: AUDIT_DEFAULT_RETENTION_MS, maxEntries });

async function waitFor<T>(fn: () => T | Promise<T>, pred: (v: T) => boolean, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (pred(v)) return v;
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("the audit log", () => {
  it("appends in order and lists newest first, by target, actor and action, paged by seq", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL, e);
    const { seqs } = await append(stub, e, [
      entry("run.cancel", "run:run_a"),
      entry("run.replay", "run:run_a"),
      entry("key.create", "key:k_1", Date.now(), ci),
      entry("run.cancel", "run:run_b"),
    ]);
    expect(seqs).toEqual([1, 2, 3, 4]);
    const all = await stub.auditList({ env: e, query: {} });
    expect(all.entries.map((x) => x.seq)).toEqual([4, 3, 2, 1]);
    expect(all.next).toBeUndefined();
    expect(all.entries[0]).toMatchObject({ seq: 4, action: "run.cancel", target: { kind: "run", id: "run_b" }, actor: alice });

    const run = await stub.auditList({ env: e, query: { target: "run:run_a" } });
    expect(run.entries.map((x) => x.action)).toEqual(["run.replay", "run.cancel"]);
    const byCi = await stub.auditList({ env: e, query: { actor: "key:k_ci" } });
    expect(byCi.entries.map((x) => x.seq)).toEqual([3]);
    const runFamily = await stub.auditList({ env: e, query: { action: "run." } });
    expect(runFamily.entries.map((x) => x.seq)).toEqual([4, 2, 1]);
    const exact = await stub.auditList({ env: e, query: { action: "run.cancel" } });
    expect(exact.entries.map((x) => x.seq)).toEqual([4, 1]);

    const first = await stub.auditList({ env: e, query: { limit: 2 } });
    expect(first.entries.map((x) => x.seq)).toEqual([4, 3]);
    expect(first.next).toBe(3);
    const second = await stub.auditList({ env: e, query: { limit: 2, before: first.next } });
    expect(second.entries.map((x) => x.seq)).toEqual([2, 1]);
  });

  it("keeps entries in time order whatever clock each isolate sent", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL, e);
    const now = Date.now();
    await append(stub, e, [entry("a.one", "x:1", now), entry("a.two", "x:2", now - 5_000)]);
    const { entries } = await stub.auditList({ env: e, query: {} });
    // The later entry is never dated before the one ahead of it.
    expect(entries.map((x) => x.at)).toEqual([now, now]);
    const since = await stub.auditList({ env: e, query: { since: now - 1 } });
    expect(since.entries).toHaveLength(2);
  });

  it("prunes entries past retention on its alarm, oldest first, and goes on from the last seq", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL, e);
    const now = Date.now();
    // The handler's clock is the one entries are dated by, so a fake clock
    // is entries dated in the past.
    await append(stub, e, [
      entry("old.one", "x:1", now - 91 * DAY),
      entry("old.two", "x:2", now - 90 * DAY - 1_000),
      entry("kept", "x:3", now - 89 * DAY),
      entry("new", "x:4", now),
    ]);
    await runDurableObjectAlarm(stub as unknown as DurableObjectStub);
    const left = await stub.auditList({ env: e, query: {} });
    expect(left.entries.map((x) => x.action)).toEqual(["new", "kept"]);

    // A shorter retention, which the next append carries, prunes the rest.
    await stub.auditAppend({ env: e, entries: [entry("newest", "x:5", now)], retentionMs: DAY, maxEntries: 1_000_000 });
    await runInDurableObject(stub as unknown as DurableObjectStub, async (_i, state) => {
      state.storage.sql.exec(`UPDATE audit_entry SET at = ?`, now - 2 * DAY);
    });
    await runDurableObjectAlarm(stub as unknown as DurableObjectStub);
    expect((await stub.auditList({ env: e, query: {} })).entries).toEqual([]);
    // An emptied log never hands a seq out twice.
    const { seqs } = await append(stub, e, [entry("after", "x:6", now)]);
    expect(seqs).toEqual([6]);
  });

  it("refuses entries at its cap without evicting any, and raises audit.full once each time it fills", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL_ALERT, e);
    const now = Date.now();
    const kept = await append(stub, e, [entry("one", "x:1", now - 100 * DAY), entry("two", "x:2", now)], 3);
    expect(kept).toEqual({ seqs: [1, 2] });
    // One fits; the rest are refused, and nothing older goes to make room.
    const over = await append(stub, e, [entry("three", "x:3", now), entry("four", "x:4", now)], 3);
    expect(over).toEqual({ seqs: [3], full: true });
    expect(await append(stub, e, [entry("five", "x:5", now)], 3)).toEqual({ seqs: [], full: true });
    expect((await stub.auditList({ env: e, query: {} })).entries.map((x) => x.action)).toEqual(["three", "two", "one"]);

    const full = () => alertDeliveries.filter((d) => d.delivery.env === e && d.delivery.event.type === "audit.full");
    const raised = await waitFor(full, (d) => d.length === 1);
    expect(raised[0]!.delivery.event).toMatchObject({ type: "audit.full", entries: 3, cap: 3 });

    // Age frees room, which arms the alert again for the next fill.
    await runDurableObjectAlarm(stub as unknown as DurableObjectStub);
    expect(await append(stub, e, [entry("six", "x:6", now)], 3)).toEqual({ seqs: [4] });
    expect(await append(stub, e, [entry("seven", "x:7", now)], 3)).toEqual({ seqs: [], full: true });
    await waitFor(full, (d) => d.length === 2);
  });


  it("raises audit.full again after an append fits, as when the cap is raised", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL_ALERT, e);
    const now = Date.now();
    const full = () => alertDeliveries.filter((d) => d.delivery.env === e && d.delivery.event.type === "audit.full");
    await append(stub, e, [entry("one", "x:1", now), entry("two", "x:2", now)], 2);
    expect(await append(stub, e, [entry("three", "x:3", now)], 2)).toEqual({ seqs: [], full: true });
    await waitFor(full, (d) => d.length === 1);
    // A larger cap: this one fits, with nothing pruned.
    expect(await append(stub, e, [entry("three", "x:3", now)], 4)).toEqual({ seqs: [3] });
    await append(stub, e, [entry("four", "x:4", now)], 4);
    expect(await append(stub, e, [entry("five", "x:5", now)], 4)).toEqual({ seqs: [], full: true });
    const raised = await waitFor(full, (d) => d.length === 2);
    expect(raised[1]!.delivery.event).toMatchObject({ entries: 4, cap: 4 });
  });

  it("folds a machine's repeats into its entry from the same hour, per actor and target, adding no row", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL, e);
    const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const mint = (actor: AuditActor, at: number, i: number): AuditEntryInput => ({
      ...entry("token.mint", "token:run:", at, actor),
      detail: { route: "tokens", i },
      fold: true,
    });
    const other: AuditActor = { id: "key:k_other", name: "other", source: "key", role: "operator" };
    for (let i = 0; i < 100; i++) await append(stub, e, [mint(ci, hourStart + i, i)], 3);
    await append(stub, e, [mint(other, hourStart + 200, 0), mint(other, hourStart + 201, 1)], 3);
    const { entries } = await stub.auditList({ env: e, query: {} });
    expect(entries.map((x) => [x.actor.id, x.count, x.at, x.last, x.detail?.i])).toEqual([
      ["key:k_other", 2, hourStart + 200, hourStart + 201, 1],
      ["key:k_ci", 100, hourStart, hourStart + 99, 99],
    ]);
    // A cap of 3 held both, with room for one more: folding counts for nothing.
    expect((await append(stub, e, [entry("plain", "x:1", hourStart + 300)], 3)).full).toBeUndefined();
    // The next hour starts an entry of its own; an entry without `fold` is always its own.
    await append(stub, e, [mint(ci, hourStart + 3_600_000, 100)], 10);
    await append(stub, e, [entry("token.mint", "token:run:", hourStart + 3_600_001, ci), entry("token.mint", "token:run:", hourStart + 3_600_002, ci)], 10);
    expect((await stub.auditList({ env: e, query: { actor: "key:k_ci" } })).entries.map((x) => x.count)).toEqual([
      undefined,
      undefined,
      undefined,
      100,
    ]);
  });

  it("never folds a key's entry into a session's that shares its actor id", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL, e);
    const at = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 10;
    // A CLI session that began with the env key carries its id.
    const cliSession: AuditActor = { id: "env-key", source: "cli-session", role: "admin", login: "env-key", session: "s_cli" };
    const envKey: AuditActor = { id: "env-key", source: "env-key", role: "admin" };
    for (const [action, target] of [
      ["run.replay", "run:run_a"],
      ["token.mint", "token:trigger:send-receipt"],
      ["token.mint", "token:runner:billing"],
    ] as const) {
      // Asked to fold or not, a session's entry is never one to fold into.
      await append(stub, e, [{ ...entry(action, target, at, cliSession), detail: { by: "person" }, fold: true }]);
      await append(stub, e, [{ ...entry(action, target, at + 1, envKey), detail: { by: "key" }, fold: true }]);
      await append(stub, e, [{ ...entry(action, target, at + 2, envKey), detail: { by: "key" }, fold: true }]);
      const rows = (await stub.auditList({ env: e, query: { target } })).entries;
      expect(rows.map((x) => [x.actor.source, x.count, x.detail?.by])).toEqual([
        ["env-key", 2, "key"],
        ["cli-session", undefined, "person"],
      ]);
    }
  });

  it("folds a service binding's machine-rate entries by caller, apart from every other caller's", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL, e);
    const at = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 10;
    const billing: AuditActor = { id: "internal:billing", name: "billing", source: "internal", role: "operator" };
    const search: AuditActor = { id: "internal:search", name: "search", source: "internal", role: "operator" };
    const fold = (actor: AuditActor, i: number): AuditEntryInput => ({
      ...entry("token.mint", "token:trigger:send-receipt", at + i, actor),
      fold: true,
    });
    await append(stub, e, [fold(billing, 0), fold(billing, 1), fold(billing, 2)]);
    await append(stub, e, [fold(search, 3)]);
    // A key with the same action and target folds on its own too.
    await append(stub, e, [fold(ci, 4), fold(ci, 5)]);
    const rows = (await stub.auditList({ env: e, query: { target: "token:trigger:send-receipt" } })).entries;
    expect(rows.map((x) => [x.actor.id, x.count])).toEqual([
      ["key:k_ci", 2],
      ["internal:search", undefined],
      ["internal:billing", 3],
    ]);
  });

  it("keeps a folded entry's longest lifetime, its first ray, and folds per IP address", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL, e);
    const at = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 10;
    const mint = (i: number, expiresInMs: number, ip?: string): AuditEntryInput => ({
      ...entry("token.mint", "token:run:", at + i, ci),
      detail: { expiresInMs, i },
      ray: `ray-${i}`,
      ...(ip === undefined ? {} : { ip }),
      fold: true,
    });
    await append(stub, e, [mint(0, 7_200_000, "203.0.113.1"), mint(1, 86_400_000, "203.0.113.1"), mint(2, 3_600_001, "203.0.113.1")]);
    await append(stub, e, [mint(3, 7_200_000, "198.51.100.2")]);
    const rows = (await stub.auditList({ env: e, query: {} })).entries;
    expect(rows.map((x) => [x.ip, x.count, x.detail, x.ray])).toEqual([
      ["198.51.100.2", undefined, { expiresInMs: 7_200_000, i: 3 }, "ray-3"],
      ["203.0.113.1", 3, { expiresInMs: 86_400_000, i: 2 }, "ray-0"],
    ]);
    // The key a row matches on is the hub's, never listed.
    expect(JSON.stringify(rows)).not.toContain('"fold"');
  });

  it("stays full after an append that only folded, and alerts once", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL_ALERT, e);
    const at = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 10;
    const mint: AuditEntryInput = { ...entry("token.mint", "token:run:", at, ci), fold: true };
    const full = () => alertDeliveries.filter((d) => d.delivery.env === e && d.delivery.event.type === "audit.full");
    await append(stub, e, [mint, entry("two", "x:2", at)], 2);
    expect((await append(stub, e, [entry("three", "x:3", at)], 2)).full).toBe(true);
    await waitFor(full, (d) => d.length === 1);
    // A fold takes no room, so it says nothing of room either.
    expect(await append(stub, e, [{ ...mint, at: at + 1 }], 2)).toEqual({ seqs: [1] });
    expect((await append(stub, e, [entry("four", "x:4", at)], 2)).full).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(full()).toHaveLength(1);
  });

  it("lists a folded entry from before since when its latest action is inside it", async () => {
    const e = freshEnv();
    const stub = hub(env.RUNMILL, e);
    const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
    const mint = (offset: number): AuditEntryInput => ({ ...entry("token.mint", "token:run:", hourStart + offset, ci), fold: true });
    await append(stub, e, [entry("early", "x:1", hourStart + 1)]);
    await append(stub, e, [mint(60_000), mint(50 * 60_000)]);
    const since = hourStart + 30 * 60_000;
    expect((await stub.auditList({ env: e, query: { since } })).entries.map((x) => [x.action, x.count])).toEqual([["token.mint", 2]]);
    expect((await stub.auditList({ env: e, query: { since: hourStart + 55 * 60_000 } })).entries).toEqual([]);
  });
});

interface QueueStub {
  enqueue(item: {
    env: string;
    queue: string;
    taskId: string;
    payload: string;
    runId?: RunId;
    delay?: number;
    replayOf?: RunId;
    initiator?: string;
  }): Promise<{ runId: RunId; deduplicated: boolean }>;
}

interface RunStub {
  getState(): Promise<RunSnapshot>;
  cancel(args?: { by?: string }): Promise<{ canceled: boolean }>;
}

const queueOf = (e: string, q: string) => env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(e, q))) as unknown as QueueStub;
const runOf = (e: string, id: RunId) => env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(e, id))) as unknown as RunStub;

async function settled(e: string, id: RunId, pred: (s: RunSnapshot) => boolean = (s) => s.finishedAt !== undefined) {
  return waitFor(
    async () => {
      try {
        return await runOf(e, id).getState();
      } catch {
        return undefined;
      }
    },
    (s): s is RunSnapshot => s !== undefined && pred(s)
  ) as Promise<RunSnapshot>;
}

describe("a run's own record of who started and canceled it", () => {
  it("reads as code with no initiator, and keeps a request's actor through a start at once and a queued one", async () => {
    const e = freshEnv();
    const queue = queueOf(e, "simple");
    const fromCode = await queue.enqueue({ env: e, queue: "simple", taskId: "simple", payload: superjson.stringify({ n: 1 }) });
    expect((await settled(e, fromCode.runId)).initiator).toEqual({ kind: "code" });

    const initiator = storedInitiatorText({ by: alice })!;
    const now = await queue.enqueue({ env: e, queue: "simple", taskId: "simple", payload: superjson.stringify({ n: 2 }), initiator });
    expect((await settled(e, now.runId)).initiator).toEqual({ kind: "request", by: alice });
    // A delayed item is stored and dispatched later, from its row.
    const later = await queue.enqueue({
      env: e,
      queue: "simple",
      taskId: "simple",
      payload: superjson.stringify({ n: 3 }),
      delay: 50,
      initiator,
    });
    expect((await settled(e, later.runId)).initiator).toEqual({ kind: "request", by: alice });

    // A replay, and a bulk action's replay, say what they replayed.
    const replay = await queue.enqueue({
      env: e,
      queue: "simple",
      taskId: "simple",
      payload: superjson.stringify({ n: 2 }),
      replayOf: now.runId,
      initiator,
    });
    expect((await settled(e, replay.runId)).initiator).toEqual({ kind: "replay", runId: now.runId, by: alice });
    const bulk = await queue.enqueue({
      env: e,
      queue: "simple",
      taskId: "simple",
      payload: superjson.stringify({ n: 2 }),
      replayOf: now.runId,
      initiator: storedInitiatorText({ bulk: "bulk_01jx0000000000000000000000" as never }),
    });
    expect((await settled(e, bulk.runId)).initiator).toEqual({
      kind: "bulk",
      bulkId: "bulk_01jx0000000000000000000000",
      runId: now.runId,
    });
  });

  it("gives a shard created before the initiator column the column on its first item that carries one", async () => {
    const e = freshEnv();
    const queue = queueOf(e, "simple");
    const first = await queue.enqueue({ env: e, queue: "simple", taskId: "simple", payload: superjson.stringify({ n: 1 }) });
    await settled(e, first.runId);
    const stub = env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(e, "simple")));
    // As a shard created at format 1 before this release has it. This
    // instance has not been handed an initiator yet, so it checks the table.
    await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec(`ALTER TABLE queue_item DROP COLUMN initiator`);
    });
    const after = await queue.enqueue({
      env: e,
      queue: "simple",
      taskId: "simple",
      payload: superjson.stringify({ n: 2 }),
      initiator: storedInitiatorText({ by: ci })!,
    });
    expect((await settled(e, after.runId)).initiator).toEqual({ kind: "request", by: ci });
  });

  it("keeps the column it added when an admission that carried an initiator rolls back", async () => {
    const e = freshEnv();
    const queue = queueOf(e, "simple");
    const warm = await queue.enqueue({ env: e, queue: "simple", taskId: "simple", payload: superjson.stringify({ n: 0 }) });
    await settled(e, warm.runId);
    const stub = env.RUNMILL.get(env.RUNMILL.idFromName(queueDOName(e, "simple")));
    // A shard from before the column.
    await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec(`ALTER TABLE queue_item DROP COLUMN initiator`);
    });
    const initiator = storedInitiatorText({ by: ci })!;
    // The second item fails as it is stored, and the transaction storing
    // both rolls back.
    setCoupledWriteInjector((args) =>
      args.env === e && args.site === "queue-admit" ? new Error("injected: storing the second item") : undefined
    );
    try {
      await expect(
        (queue as unknown as { enqueueMany(args: unknown): Promise<unknown> }).enqueueMany({
          env: e,
          queue: "simple",
          items: [
            { taskId: "simple", payload: superjson.stringify({ n: 1 }), initiator },
            { taskId: "simple", payload: superjson.stringify({ n: 2 }), initiator, idempotencyKey: "second" },
          ],
        })
      ).rejects.toThrow(/injected/);
    } finally {
      setCoupledWriteInjector(undefined);
    }
    // The next item that carries one is stored, with it.
    const after = await queue.enqueue({ env: e, queue: "simple", taskId: "simple", payload: superjson.stringify({ n: 3 }), initiator });
    expect((await settled(e, after.runId)).initiator).toEqual({ kind: "request", by: ci });
  });

  it("records who canceled it on the status write, for a request's actor and a bulk action", async () => {
    const e = freshEnv();
    const queue = queueOf(e, "simple");
    const parked = await queue.enqueue({ env: e, queue: "simple", taskId: "gate", payload: superjson.stringify({ token: `hold-${e}` }) });
    await settled(e, parked.runId, (s) => s.status === "waiting" || s.status === "running");
    expect((await runOf(e, parked.runId).cancel({ by: cancelByActor(alice) })).canceled).toBe(true);
    expect((await settled(e, parked.runId, (s) => s.status === "canceled")).canceledBy).toEqual({ kind: "request", by: alice });

    // A cancel that came before the run started keeps who planted it.
    const early = "run_01jx0000000000000000000001" as RunId;
    await runOf(e, early).cancel({ by: "bulk_01jx0000000000000000000002" });
    await queue.enqueue({ env: e, queue: "simple", taskId: "simple", payload: superjson.stringify({ n: 1 }), runId: early });
    expect((await settled(e, early, (s) => s.status === "canceled")).canceledBy).toEqual({
      kind: "bulk",
      bulkId: "bulk_01jx0000000000000000000002",
    });
  });
});

interface TokenStub {
  completeTokenById(args: { env: string; key: string; resultJson: string; completedBy?: string }): Promise<boolean>;
}

describe("a wait's record of who completed it", () => {
  it("rides on the token's delivery to the wait, and on a completion kept before the run parked", async () => {
    const e = freshEnv();
    const queue = queueOf(e, "simple");
    const waiting = await queue.enqueue({ env: e, queue: "simple", taskId: "gate", payload: superjson.stringify({ token: "approve-1" }) });
    await settled(e, waiting.runId, (s) => s.status === "waiting");
    const token = (key: string) => env.RUNMILL.get(env.RUNMILL.idFromName(tokenDOName(e, key))) as unknown as TokenStub;
    const grant: AuditActor = { id: "grant", source: "grant", scope: "waitpoint:approve-1" };
    expect(
      await token("approve-1").completeTokenById({
        env: e,
        key: "approve-1",
        resultJson: superjson.stringify({ ok: true }),
        completedBy: JSON.stringify(grant),
      })
    ).toBe(true);
    const done = await settled(e, waiting.runId);
    expect(done.steps.find((s) => s.tokenId === "approve-1")?.completedBy).toEqual(grant);

    // Completed before anyone waits: kept, and handed over with who did it.
    expect(
      await token("approve-2").completeTokenById({
        env: e,
        key: "approve-2",
        resultJson: superjson.stringify({ ok: true }),
        completedBy: JSON.stringify(alice),
      })
    ).toBe(true);
    const late = await queue.enqueue({ env: e, queue: "simple", taskId: "gate", payload: superjson.stringify({ token: "approve-2" }) });
    const lateDone = await settled(e, late.runId);
    expect(lateDone.steps.find((s) => s.tokenId === "approve-2")?.completedBy).toEqual(alice);

    // Code that completes a token names nobody.
    const third = await queue.enqueue({ env: e, queue: "simple", taskId: "gate", payload: superjson.stringify({ token: "approve-3" }) });
    await settled(e, third.runId, (s) => s.status === "waiting");
    await token("approve-3").completeTokenById({ env: e, key: "approve-3", resultJson: superjson.stringify({}) });
    const thirdDone = await settled(e, third.runId);
    expect(thirdDone.steps.find((s) => s.tokenId === "approve-3")?.completedBy).toBeUndefined();
  });
});

describe("the sign-in hub's new keys", () => {
  it("raise auth.key-created, never with the key itself", async () => {
    const e = freshEnv();
    const auth = env.RUNMILL_ALERT.get(env.RUNMILL_ALERT.idFromName(authDOName(e))) as unknown as {
      authKeyCreate(args: { env: string; now: number; key: Record<string, unknown> }): Promise<{ key: { id: string } }>;
    };
    const created = await auth.authKeyCreate({
      env: e,
      now: Date.now(),
      key: { hash: `hash-${e}`, name: "ci", role: "operator", createdBy: JSON.stringify({ id: "env-key", name: "owner" }) },
    });
    const raised = await waitFor(
      () => alertDeliveries.filter((d) => d.delivery.env === e && d.delivery.event.type === "auth.key-created"),
      (d) => d.length === 1
    );
    expect(raised[0]!.delivery.event).toMatchObject({ keyId: created.key.id, name: "ci", role: "operator", createdBy: "owner" });
    expect(JSON.stringify(raised[0]!.delivery.event)).not.toContain(`hash-${e}`);
    // A retried create finds the key it made and raises nothing again.
    await auth.authKeyCreate({
      env: e,
      now: Date.now(),
      key: { hash: `hash-${e}`, name: "ci", role: "operator", createdBy: "{}" },
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(alertDeliveries.filter((d) => d.delivery.env === e && d.delivery.event.type === "auth.key-created")).toHaveLength(1);
  });
});

describe("what the run-side fields cost", () => {
  const meterNs = () => env.RUNMILL_METER;
  const q = (e: string) => meterNs().get(meterNs().idFromName(queueDOName(e, "meter-q"))) as unknown as QueueStub;
  const r = (e: string, id: RunId) => meterNs().get(meterNs().idFromName(runDOName(e, id))) as unknown as RunStub;
  const t = (e: string, key: string) => meterNs().get(meterNs().idFromName(tokenDOName(e, key))) as unknown as TokenStub;

  async function finished(e: string, id: RunId, status: RunSnapshot["status"] = "completed") {
    return waitFor(
      async () => {
        try {
          return await r(e, id).getState();
        } catch {
          return undefined;
        }
      },
      (s) => s?.status === status
    );
  }

  /**
   * Rows written in `e` by `act` on the objects these fields ride on (the
   * queue, the run, the token), alarms and depth samples left out as the
   * ledger leaves them out, once everything there has been quiet for a
   * while. Index objects are left out: which one a run lists in depends on
   * its random id, so a run may be the first in its shard and create it.
   */
  async function rowsWritten(e: string, act: () => Promise<void>): Promise<Record<string, number>> {
    meter.reset();
    await act();
    await waitFor(
      () => meter.lastAt(e),
      (last) => last > 0 && Date.now() - last > 400,
      15_000
    );
    const by: Record<string, number> = {};
    for (const row of meter.rows(e)) {
      if (row.role === "index" || row.role === "indexdir" || row.written === 0) continue;
      // Rows as the ledger counts them: no alarms, no depth samples. A
      // queue arms its alarm for duties that come due on a clock (a lane
      // check, a depth sample) whichever run's enqueue is in flight then, and
      // the meter counts each `setAlarm` as a row. Measured, that was the
      // one difference this test ever saw: about one run in ten, a single
      // `enqueue` `setAlarm` in the last measurement of the completion phase,
      // where neither side's enqueue carries an initiator and the code the
      // queue runs is the same on both.
      if (row.kind === "setAlarm" || row.table === "queue_depth") continue;
      by[row.role] = (by[row.role] ?? 0) + row.written;
    }
    return by;
  }

  /**
   * `plain` and `traced`, measured in turn three times each, so work one
   * leaves for the next (a queue item's deferred delete) lands on both. The
   * traced side must cost no row more, on any of those objects, than the
   * plain side does at its most, and as little at its least.
   */
  async function expectSameRows(e: string, plain: (i: number) => Promise<void>, traced: (i: number) => Promise<void>) {
    await plain(-2);
    await plain(-1);
    const a: Array<Record<string, number>> = [];
    const b: Array<Record<string, number>> = [];
    for (let i = 0; i < 3; i++) {
      a.push(await rowsWritten(e, () => plain(i)));
      b.push(await rowsWritten(e, () => traced(i)));
    }
    for (const role of new Set([...a, ...b].flatMap((m) => Object.keys(m)))) {
      const of = (ms: Array<Record<string, number>>) => ms.map((m) => m[role] ?? 0);
      expect(Math.max(...of(b)), `${role}: ${JSON.stringify({ plain: a, traced: b })}`).toBeLessThanOrEqual(Math.max(...of(a)));
      expect(Math.min(...of(b)), `${role}: ${JSON.stringify({ plain: a, traced: b })}`).toBe(Math.min(...of(a)));
    }
  }

  it("adds no row to a trigger, a token completion or a cancel", { timeout: 90_000 }, async () => {
    const e = freshEnv();
    const trigger = async (initiator?: string) => {
      const { runId } = await q(e).enqueue({
        env: e,
        queue: "meter-q",
        taskId: "meter-trivial",
        payload: superjson.stringify(null),
        ...(initiator === undefined ? {} : { initiator }),
      });
      const done = await finished(e, runId);
      if (initiator !== undefined) expect(done?.initiator).toEqual({ kind: "request", by: alice });
    };
    await expectSameRows(e, () => trigger(), () => trigger(storedInitiatorText({ by: alice })));

    const parkAndComplete = async (key: string, completedBy?: string) => {
      const { runId } = await q(e).enqueue({ env: e, queue: "meter-q", taskId: "meter-token", payload: superjson.stringify({ token: key }) });
      await finished(e, runId, "waiting");
      await t(e, key).completeTokenById({
        env: e,
        key,
        resultJson: superjson.stringify({ ok: true }),
        ...(completedBy === undefined ? {} : { completedBy }),
      });
      await finished(e, runId);
    };
    await expectSameRows(
      e,
      (i) => parkAndComplete(`plain-${i}`),
      (i) => parkAndComplete(`actor-${i}`, JSON.stringify(alice))
    );

    const parkAndCancel = async (key: string, by?: string) => {
      const { runId } = await q(e).enqueue({ env: e, queue: "meter-q", taskId: "meter-token", payload: superjson.stringify({ token: key }) });
      await finished(e, runId, "waiting");
      await r(e, runId).cancel(by === undefined ? undefined : { by });
      await finished(e, runId, "canceled");
    };
    await expectSameRows(
      e,
      (i) => parkAndCancel(`cancel-plain-${i}`),
      (i) => parkAndCancel(`cancel-actor-${i}`, cancelByActor(alice))
    );
});
});
