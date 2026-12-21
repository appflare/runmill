/**
 * Drives one scenario of the load simulation (see `profile.ts`) and prints
 * its result as JSON after `SIM_MARKER`, for the CLI (`cli.ts`). Run through
 * the CLI, not on its own.
 *
 * It holds a backlog (`SimLoad`): reading the meter as the scenario runs,
 * it offers a run whenever fewer than the scenario's `pending` wait for
 * their first start, and evicts each run object once its run has completed
 * and it has been idle `SETTLED_IDLE_MS`.
 *
 * Everything the verdicts read is observed from outside the engine, so a
 * candidate need not instrument itself: completions and slot hold come from
 * the meter's record of each queue's `DELETE FROM queue_item` and each `start`
 * call to a run object, requests and calls from the meter's entry and call
 * records, latency from the engine's latency hook, which every cross-object
 * call passes through. Only the gauges need the engine's cooperation
 * (`noteGauge`), and a candidate that adds an in-memory collection without
 * one is reported as having none.
 */
import { env } from "cloudflare:test";
import superjson from "superjson";
import { it } from "vitest";
import {
  gaugePeaks,
  gaugeSeconds,
  latencyQuantile,
  latencyStats,
  newRunId,
  queueShardDOName,
  queueShardKey,
  queueWatch,
  setGauges,
  setLatencyModel,
  setQueueWatch,
  setTimeCompression,
  type LatencyDistribution,
} from "../../src/index";
import { costOf } from "../ledger/ledger";
import { countingNamespace, meter } from "../meter";
import { backlogFloor, backlogOf, SETTLED_IDLE_MS, SIM_MARKER, type SimResult, type SimScenario, type SimSecond, type Summary } from "./profile";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL_SIM: DurableObjectNamespace;
    SIM_SCENARIO: string;
  }
}

/** Runs a bulk trigger enqueues on one shard at once. */
const BULK_CHUNK = 100;

/**
 * Failed triggers (a bulk chunk counts once) after which the harness stops
 * offering runs. A candidate that rejects every enqueue answers at once, so
 * the backlog loop would otherwise send hundreds of thousands in a window.
 * One failure already fails the scenario (`drained`).
 */
const MAX_FAILED_TRIGGERS = 100;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function summary(xs: number[]): Summary {
  if (xs.length === 0) return { n: 0, p50: 0, p90: 0, p99: 0, max: 0, mean: 0 };
  const s = Float64Array.from(xs).sort();
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  const r = (n: number) => Math.round(n * 10) / 10;
  let sum = 0;
  for (const x of s) sum += x;
  return { n: s.length, p50: r(at(0.5)), p90: r(at(0.9)), p99: r(at(0.99)), max: r(s[s.length - 1]!), mean: r(sum / s.length) };
}

/** Lost-dispatch interval of the engine's default lease under `compression` (see `#lostDispatchMs`). */
const lostDispatchMs = (compression: number) => {
  const scaled = (ms: number) => (compression === 1 ? ms : Math.max(1, Math.round(ms / compression)));
  return Math.max(scaled(50), Math.floor(scaled(60_000) / 12));
};

it("simulates sustained load", async () => {
  const sc = JSON.parse(env.SIM_SCENARIO) as SimScenario;
  const e = `sim${sc.name.replace(/[^a-z0-9]/gi, "")}${Date.now().toString(36)}`;
  const ns = countingNamespace(env.RUNMILL_SIM);
  const payload = superjson.stringify(null);
  const rand = (() => {
    let a = sc.seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })();

  setTimeCompression(sc.compression);
  if (sc.latency) {
    const { warm, fresh, scale, tail } = sc.latency;
    setLatencyModel(e, { warm, fresh, scale, tail, seed: sc.seed });
  }
  setQueueWatch(e, true);
  meter.reset();
  meter.simPhysics = sc.physics;

  // The harness's half of a Worker's round trip to an object, each way.
  const workerHalf = (): Promise<void> | undefined => {
    if (!sc.latency) return undefined;
    const ms = (latencyQuantile(sc.latency.workerToDo as LatencyDistribution, rand()) * sc.latency.scale) / 2;
    return sleep(ms) as Promise<void>;
  };

  const sentAt = new Map<string, number>();
  const acceptedAt = new Map<string, number>();
  const acceptMs: number[] = [];
  const failures: string[] = [];
  let failed = 0;
  let offered = 0;
  const shardOf = (i: number) => i % sc.shards;
  const queueStub = (shard: number) =>
    ns.get(ns.idFromName(queueShardDOName(e, sc.queue, shard))) as unknown as {
      enqueue(item: Record<string, unknown>): Promise<unknown>;
      enqueueMany(args: Record<string, unknown>): Promise<unknown>;
    };
  const fail = (err: unknown) => {
    failed++;
    if (failures.length < 10) failures.push(String(err).slice(0, 300));
  };

  // Event-loop lag: a 50 ms timer, and how late it fires.
  const lagSamples: number[] = [];
  const lagBySecond: number[] = [];
  let lagOn = true;
  const t0 = Date.now();
  setGauges(e, true);
  const lagLoop = (async () => {
    let last = Date.now();
    while (lagOn) {
      await sleep(50);
      const now = Date.now();
      const lag = Math.max(0, now - last - 50);
      last = now;
      lagSamples.push(lag);
      const sec = Math.floor((now - t0) / 1000);
      lagBySecond[sec] = Math.max(lagBySecond[sec] ?? 0, lag);
    }
  })();

  // What the harness sees of each run, read off the meter as it happens:
  // completions, first starts (which end a run's wait), and when each run
  // object was last busy, for eviction.
  const completedAt = new Map<string, number>();
  const finishAttempts = new Map<string, number>();
  const firstStart = new Map<string, number>();
  const starts = new Map<string, number>();
  /** Run id to its object's id, from the start call. */
  const objOf = new Map<string, string>();
  /** Run object to the time of its last request, call or write. */
  const lastBusy = new Map<string, number>();
  /** Run objects that have had a request and have not been evicted since. */
  const live = new Set<string>();
  /** Run objects whose run completed, awaiting eviction. */
  const settling = new Set<string>();
  /** Run objects sent `__simEvict` that have not answered yet. */
  const evicting = new Set<string>();
  let liveRunsPeak = 0;
  const liveBySecond: number[] = [];
  let reawakened = 0;
  const reawakenedBy: Record<string, number> = {};
  let seenEvents = 0;
  let seenCalls = 0;
  let seenEntries = 0;
  let lastEvictionPass = 0;
  const runCache = new Map<string, string | false>();
  /** The run id of a run object of this scenario, or undefined for any other object. */
  const runOf = (obj: string): string | undefined => {
    const hit = runCache.get(obj);
    if (hit !== undefined) return hit || undefined;
    const id = meter.identity(obj);
    if (id?.role === undefined) return undefined;
    const key = id.env === e && id.role === "run" ? id.key! : false;
    runCache.set(obj, key);
    return key || undefined;
  };
  const busy = (obj: string, at: number) => {
    if (runOf(obj) !== undefined && at > (lastBusy.get(obj) ?? 0)) lastBusy.set(obj, at);
  };
  // `SETTLED_IDLE_MS`: a run object whose run completed and that has been
  // idle since is reset, so workerd closes its database. Never one serving a
  // request: one still awaiting a reply would lose what it holds in memory.
  // The object checks again itself, as a request may have begun since: it
  // answers false when busy, and is tried again on a later pass. Reset, it
  // notes the reset in the meter (`simEvicted`) and the call rejects.
  const evict = (obj: string) => {
    evicting.add(obj);
    const stub = ns.get(ns.idFromString(obj)) as unknown as { __simEvict(): Promise<false> };
    void stub.__simEvict().then(
      () => void evicting.delete(obj),
      () => {
        evicting.delete(obj);
        // Unless a request has already woken it again (see `scan`).
        if (meter.simEvicted.has(obj)) {
          settling.delete(obj);
          live.delete(obj);
        }
      }
    );
  };
  /**
   * Read what the meter recorded since the last call. A statement's cursor
   * counts its rows as it is consumed, so a write is read once it is
   * `settleMs` old.
   */
  const scan = (settleMs: number) => {
    const now = Date.now();
    const calls = meter.calls;
    for (; seenCalls < calls.length; seenCalls++) {
      const c = calls[seenCalls]!;
      busy(c.from, c.at);
      if (c.method !== "start") continue;
      const runId = runOf(c.to);
      if (runId === undefined) continue;
      objOf.set(runId, c.to);
      starts.set(runId, (starts.get(runId) ?? 0) + 1);
      if (!firstStart.has(runId)) firstStart.set(runId, c.at);
    }
    const entries = meter.entries;
    for (; seenEntries < entries.length; seenEntries++) {
      const en = entries[seenEntries]!;
      if (runOf(en.obj) === undefined) continue;
      busy(en.obj, en.at);
      const evictedAt = meter.simEvicted.get(en.obj);
      if (evictedAt !== undefined && en.seq > evictedAt) {
        meter.simEvicted.delete(en.obj);
        reawakened++;
        reawakenedBy[en.method] = (reawakenedBy[en.method] ?? 0) + 1;
        // Woken again: it is evicted again once idle.
        settling.add(en.obj);
      }
      live.add(en.obj);
    }
    if (live.size > liveRunsPeak) liveRunsPeak = live.size;
    const sec = Math.floor((now - t0) / 1000);
    liveBySecond[sec] = Math.max(liveBySecond[sec] ?? 0, live.size);
    const events = meter.events;
    for (; seenEvents < events.length; seenEvents++) {
      const ev = events[seenEvents]!;
      if (ev.at > now - settleMs) break;
      busy(ev.obj, ev.at);
      if (ev.kind !== "DELETE" || ev.table !== "queue_item") continue;
      const id = meter.identity(ev.obj);
      if (id?.env !== e) continue;
      for (const b of ev.bindings ?? []) {
        if (typeof b !== "string" || !sentAt.has(b)) continue;
        finishAttempts.set(b, (finishAttempts.get(b) ?? 0) + 1);
        if ((ev.cursor?.rowsWritten ?? 0) > 0 && !completedAt.has(b)) {
          completedAt.set(b, ev.at);
          const obj = objOf.get(b);
          if (obj !== undefined && live.has(obj)) settling.add(obj);
        }
      }
    }
    if (now - lastEvictionPass >= 100) {
      lastEvictionPass = now;
      for (const obj of settling) {
        if (!evicting.has(obj) && (lastBusy.get(obj) ?? 0) <= now - SETTLED_IDLE_MS && !meter.inFlight.has(obj)) evict(obj);
      }
    }
  };

  /**
   * Enqueue `ids` on `shard` in one `enqueueMany`, as a bulk trigger does. In
   * a scenario topped up in bulk (`SimLoad.bulk`), each chunk's answer is
   * timed as one accept; elsewhere only the preload is bulk, and accepts are
   * the single triggers'.
   */
  const enqueueBulk = async (shard: number, ids: string[]): Promise<void> => {
    const sent = Date.now();
    for (const id of ids) sentAt.set(id, sent);
    try {
      await workerHalf();
      await queueStub(shard).enqueueMany({
        env: e,
        queue: queueShardKey(sc.queue, shard),
        items: ids.map((runId) => ({ taskId: "sim-noop", payload, runId })),
      });
      await workerHalf();
      const now = Date.now();
      for (const id of ids) acceptedAt.set(id, now);
      if (sc.load.bulk) acceptMs.push(now - sent);
    } catch (err) {
      for (const id of ids) sentAt.delete(id);
      fail(err);
    }
  };

  // The first `preload` runs in bulk, chunks of `BULK_CHUNK` per shard.
  if (sc.load.preload > 0) {
    const perShard: string[][] = Array.from({ length: sc.shards }, () => []);
    for (let i = 0; i < sc.load.preload; i++) perShard[shardOf(i)]!.push(newRunId());
    offered += sc.load.preload;
    await Promise.all(
      perShard.map(async (ids, shard) => {
        for (let at = 0; at < ids.length; at += BULK_CHUNK) await enqueueBulk(shard, ids.slice(at, at + BULK_CHUNK));
      })
    );
  }

  const trigger = async (i: number): Promise<void> => {
    const runId = newRunId();
    const sent = Date.now();
    sentAt.set(runId, sent);
    try {
      await workerHalf();
      const shard = shardOf(i);
      await queueStub(shard).enqueue({ env: e, queue: queueShardKey(sc.queue, shard), taskId: "sim-noop", payload, runId });
      await workerHalf();
      const now = Date.now();
      acceptedAt.set(runId, now);
      acceptMs.push(now - sent);
    } catch (err) {
      sentAt.delete(runId);
      fail(err);
    }
  };

  // The sustained backlog (see `SimLoad`): keep `pending` runs waiting for
  // their first start, triggers not yet answered included, until the window
  // closes.
  const inflight = new Set<Promise<void>>();
  // Runs offered and not yet answered. They count as waiting; the cap keeps
  // the harness itself from exhausting memory.
  let unanswered = 0;
  const cap = 2_000;
  const offer = (n: number, send: () => Promise<void>) => {
    unanswered += n;
    const p = send().finally(() => {
      unanswered -= n;
      inflight.delete(p);
    });
    inflight.add(p);
  };
  let nextShard = 0;
  const until = t0 + sc.load.seconds * 1000;
  while (Date.now() < until) {
    scan(20);
    if (failed >= MAX_FAILED_TRIGGERS) {
      failures.push(`stopped offering runs after ${failed} failed triggers, ${Math.round((Date.now() - t0) / 100) / 10} s in`);
      break;
    }
    let short = sc.load.pending - (sentAt.size - firstStart.size);
    if (sc.load.bulk) {
      // Topped up a full chunk at a time, on each shard in turn.
      while (short >= BULK_CHUNK && unanswered < cap) {
        const ids = Array.from({ length: BULK_CHUNK }, () => newRunId());
        const shard = nextShard++ % sc.shards;
        offered += BULK_CHUNK;
        offer(BULK_CHUNK, () => enqueueBulk(shard, ids));
        short -= BULK_CHUNK;
      }
    } else {
      for (; short > 0 && unanswered < cap; short--) {
        const i = offered++;
        offer(1, () => trigger(i));
      }
    }
    await sleep(5);
  }
  await Promise.all(inflight);
  const loadEnd = Date.now();

  const drainBy = loadEnd + sc.drainSeconds * 1000;
  for (;;) {
    scan(20);
    if (completedAt.size >= acceptedAt.size || Date.now() > drainBy) break;
    await sleep(50);
  }
  // A settled run's last duties (index writes) may still be in flight; let them land so they are counted.
  await sleep(1_000);
  scan(0);
  lagOn = false;
  await lagLoop;
  const end = Date.now();

  // The timeline, a second at a time from the first trigger.
  const seconds = Math.ceil((Math.max(end, ...completedAt.values()) - t0) / 1000);
  const bucket = (times: Iterable<number>) => {
    const out = new Array<number>(seconds + 1).fill(0);
    for (const t of times) out[Math.max(0, Math.floor((t - t0) / 1000))]! += 1;
    return out;
  };
  const acc = bucket(acceptedAt.values());
  const done = bucket(completedAt.values());
  const disp = bucket(firstStart.values());
  const timeline: SimSecond[] = [];
  let accBy = 0;
  let doneBy = 0;
  let dispBy = 0;
  for (let t = 0; t <= seconds; t++) {
    accBy += acc[t]!;
    doneBy += done[t]!;
    dispBy += disp[t]!;
    timeline.push({
      t,
      accepts: acc[t]!,
      completions: done[t]!,
      dispatches: disp[t]!,
      inSystem: Math.max(0, accBy - doneBy),
      holding: dispBy - doneBy,
      // An accept is timed when the harness's reply lands, which can be after the run's first start.
      pending: Math.max(0, accBy - dispBy),
      lagMs: lagBySecond[t] ?? 0,
      liveRuns: liveBySecond[t] ?? 0,
    });
  }

  const holds: number[] = [];
  const e2e: number[] = [];
  for (const [runId, at] of completedAt) {
    const s = firstStart.get(runId);
    if (s !== undefined) holds.push(at - s);
    const sent = sentAt.get(runId);
    if (sent !== undefined) e2e.push(at - sent);
  }
  const completed = completedAt.size;
  const per = (n: number) => Math.round((n / Math.max(1, completed)) * 1000) / 1000;
  const tally = (keys: string[]) => {
    const m: Record<string, number> = {};
    for (const k of keys) m[k] = (m[k] ?? 0) + 1;
    return Object.fromEntries(
      Object.entries(m)
        .sort()
        .map(([k, n]) => [k, per(n)])
    );
  };
  const entries = meter.entryRows(e);
  const calls = meter.callRows(e);
  const rows = meter.rows(e);
  let attempts = 0;
  for (const n of finishAttempts.values()) attempts += n;
  let extraStarts = 0;
  for (const n of starts.values()) extraStarts += n - 1;
  const events = queueWatch(e)?.events ?? {};
  const label = (obj: string) => {
    const id = meter.identity(obj);
    return id?.role === undefined ? obj.slice(0, 12) : `${id.role}:${id.key}`;
  };
  const lat = latencyStats(e);
  const lagSummary = summary(lagSamples);

  // A run that never started waited until the end: a candidate that loses
  // runs must not shorten its own backlog by losing them.
  const waits: Array<[number, number]> = [];
  for (const [runId, at] of acceptedAt) waits.push([at, firstStart.get(runId) ?? end]);
  const backlog = backlogOf(waits, [...completedAt.values()], backlogFloor(sc));
  const result: SimResult = {
    scenario: sc,
    env: e,
    wallSeconds: Math.round((end - t0) / 100) / 10,
    offered,
    accepted: acceptedAt.size,
    failed,
    failures,
    completed,
    drained: completed >= acceptedAt.size,
    drainSeconds: Math.round(((completed ? Math.max(...completedAt.values()) : end) - t0) / 100) / 10,
    loadSeconds: Math.round((loadEnd - t0) / 100) / 10,
    offeredRate: Math.round(offered / Math.max(0.001, (loadEnd - t0) / 1000)),
    liveRunsPeak,
    evicted: meter.simEvictions,
    reawakened,
    reawakenedBy,
    peakPending: Math.max(0, ...timeline.map((s) => s.pending)),
    peakInSystem: Math.max(0, ...timeline.map((s) => s.inSystem)),
    lostDispatchMs: lostDispatchMs(sc.compression),
    timeline,
    backlogCompletionRate: backlog.ms > 0 ? Math.round((backlog.completions / (backlog.ms / 1000)) * 10) / 10 : 0,
    backlogSeconds: Math.round(backlog.ms / 100) / 10,
    slotHold: summary(holds),
    endToEnd: summary(e2e),
    accept: summary(acceptMs),
    requestsPerRun: tally(entries.map((r) => `${r.role}.${r.method}`)),
    callsPerRun: tally(calls.map((c) => `${c.fromRole}>${c.toRole}.${c.method}`)),
    finishAttemptsPerRun: per(attempts),
    extraStartsPerRun: per(extraStarts),
    queueEventsPerRun: Object.fromEntries(Object.entries(events).map(([k, n]) => [k, per(n)])),
    cost: costOf({ scenario: sc.name, temp: "warm", rows, entries, calls, probes: new Map() }, "run", Math.max(1, completed)),
    gaugePeaks: Object.fromEntries(Object.entries(gaugePeaks(e)).map(([obj, g]) => [label(obj), g])),
    gaugeSeconds: gaugeSeconds(e),
    latency: lat && {
      coverage: Math.round((lat.calls / Math.max(1, calls.length)) * 1000) / 1000,
      calls: lat.calls,
      fresh: lat.fresh,
      wantedMeanMs: Math.round((lat.wantedMs / Math.max(1, lat.calls)) * 10) / 10,
      realizedMeanMs: Math.round((lat.realizedMs / Math.max(1, lat.calls)) * 10) / 10,
      late: summary(lat.lateMs),
      byRole: Object.fromEntries(
        Object.entries(lat.byRole).map(([role, v]) => [
          role,
          {
            calls: v.calls,
            wantedMeanMs: Math.round((v.wantedMs / v.calls) * 10) / 10,
            realizedMeanMs: Math.round((v.realizedMs / v.calls) * 10) / 10,
          },
        ])
      ),
    },
    loopLag: lagSummary,
    // A 50 ms timer running more than 50 ms late at the median: the thread
    // spends most of its time busy, and every injected latency is longer
    // than asked for.
    cpuSaturated: lagSummary.p50 > 50 || lagSummary.p90 > 250,
  };

  setLatencyModel(e, undefined);
  meter.simPhysics = undefined;
  setGauges(e, false);
  setQueueWatch(e, false);
  setTimeCompression(1);
  console.log(SIM_MARKER + JSON.stringify(result));
});
