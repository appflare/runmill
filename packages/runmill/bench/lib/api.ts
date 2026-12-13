/**
 * HTTP client for a deployed Runmill Worker, written for a driver that is
 * trying to overload it on purpose.
 *
 * Two things separate this from the durability harness client it grew out of.
 *
 * First, every call is timed and every failure is classified rather than
 * thrown. Under a flood the interesting output is not the happy path, it is
 * the shape of the failures: how many 429s, how many "Durable Object is
 * overloaded", how many subrequest-limit errors, at which concurrency they
 * start. A client that threw would lose exactly the data the round is for.
 *
 * Second, it talks to the public internet, so every latency here includes a
 * real TLS round trip to the nearest Cloudflare edge. That is not noise to be
 * subtracted: it is what a caller experiences. It does mean the driver cannot
 * claim a number is the engine's until it has shown the same number is not the
 * network's, which is what the health control in `flood.ts` is for.
 */
import { percentiles, type Percentiles } from "./stats";

export interface CallOutcome {
  ok: boolean;
  status: number;
  ms: number;
  /** Set on failure: a short stable string, grouped in the error tally. */
  kind?: string;
}

/**
 * Failure buckets. The names are matched against response bodies and thrown
 * transport errors, so a new platform failure mode shows up as `other` with
 * its message kept verbatim rather than being silently folded into a
 * neighbour.
 */
export function classify(status: number, body: string, thrown?: unknown): string {
  if (thrown !== undefined) {
    const msg = String(thrown);
    if (msg.includes("timeout") || msg.includes("TimeoutError")) return "client-timeout";
    if (msg.includes("ConnectionRefused")) return "connection-refused";
    if (msg.includes("ECONNRESET") || msg.includes("socket connection was closed"))
      return "connection-reset";
    return `transport: ${msg.slice(0, 90)}`;
  }
  const lower = body.toLowerCase();
  if (lower.includes("durable object is overloaded")) return "do-overloaded";
  if (lower.includes("too many subrequests") || lower.includes("subrequest"))
    return "subrequest-limit";
  if (lower.includes("cannot perform i/o on behalf of a different request"))
    return "io-context";
  if (lower.includes("exceeded memory")) return "do-oom";
  if (lower.includes("internal error") || lower.includes("worker threw")) return "worker-exception";
  // Cloudflare's own HTML 404, answered at the edge without invoking the
  // Worker: a workers.dev route a freshly deployed script has not reached on
  // every edge yet looks like this, and the trigger it refused created nothing.
  if (status === 404 && lower.startsWith("<!doctype html")) return "edge-404-no-worker";
  if (status === 429) return "rate-limited";
  if (status === 503) return "503-unavailable";
  if (status === 502) return "502-bad-gateway";
  if (status === 500) return `500: ${body.slice(0, 90)}`;
  return `${status}: ${body.slice(0, 90)}`;
}

export interface Result<T> {
  ok: boolean;
  status: number;
  ms: number;
  body?: T;
  kind?: string;
  raw?: string;
}

export class BenchApi {
  /** Every failure seen, by classified kind, for the deployed-error tally. */
  readonly errors = new Map<string, number>();
  /** One entry per call, keyed by a caller-supplied label. */
  readonly timings = new Map<string, number[]>();
  private calls = 0;

  constructor(
    readonly origin: string,
    readonly apiKey: string,
    readonly mount = "/admin/runmill"
  ) {}

  get base(): string {
    return `${this.origin}${this.mount}/api`;
  }

  get callCount(): number {
    return this.calls;
  }

  private note(label: string, ms: number): void {
    let bucket = this.timings.get(label);
    if (bucket === undefined) {
      bucket = [];
      this.timings.set(label, bucket);
    }
    bucket.push(ms);
  }

  noteError(kind: string): void {
    this.errors.set(kind, (this.errors.get(kind) ?? 0) + 1);
  }

  /** Percentiles for one label, or undefined when nothing was recorded. */
  stats(label: string): Percentiles | undefined {
    const bucket = this.timings.get(label);
    return bucket === undefined || bucket.length === 0 ? undefined : percentiles(bucket);
  }

  reset(): void {
    this.errors.clear();
    this.timings.clear();
    this.calls = 0;
  }

  async call<T>(
    method: string,
    path: string,
    opts: { body?: unknown; label?: string; timeoutMs?: number; auth?: boolean } = {}
  ): Promise<Result<T>> {
    const { body, label = `${method} ${path.split("?")[0]}`, timeoutMs = 30_000 } = opts;
    const url = path.startsWith("http") ? path : `${this.base}${path}`;
    const headers: Record<string, string> = {};
    if (opts.auth !== false) headers.Authorization = `Bearer ${this.apiKey}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const startedAt = performance.now();
    this.calls += 1;
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      const ms = performance.now() - startedAt;
      this.note(label, ms);
      if (!res.ok) {
        const kind = classify(res.status, text);
        this.noteError(kind);
        return { ok: false, status: res.status, ms, kind, raw: text.slice(0, 400) };
      }
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        // A path outside /api serves the dashboard HTML with status 200, so an
        // unparseable 200 is a routing mistake and must not be counted as
        // success.
        const kind = `non-json-200: ${text.slice(0, 60)}`;
        this.noteError(kind);
        return { ok: false, status: res.status, ms, kind, raw: text.slice(0, 400) };
      }
      return { ok: true, status: res.status, ms, body: parsed as T };
    } catch (err) {
      const ms = performance.now() - startedAt;
      this.note(label, ms);
      const kind = classify(0, "", err);
      this.noteError(kind);
      return { ok: false, status: 0, ms, kind };
    }
  }

  get<T>(path: string, opts: { label?: string; timeoutMs?: number } = {}): Promise<Result<T>> {
    return this.call<T>("GET", path, opts);
  }

  post<T>(
    path: string,
    body?: unknown,
    opts: { label?: string; timeoutMs?: number } = {}
  ): Promise<Result<T>> {
    return this.call<T>("POST", path, { ...opts, body });
  }

  /**
   * The cheapest thing the Worker can answer. It never reaches a Durable
   * Object, so a flood of these measures the driver, the network, and the
   * Workers runtime, and nothing of the engine. Every throughput claim in this
   * round is stated next to this number.
   */
  health(): Promise<Result<{ ok: boolean; bootId: string; isolateAgeMs: number; requests: number }>> {
    return this.call("GET", `${this.origin}/bench/health`, { label: "health", timeoutMs: 20_000 });
  }

  trigger(
    taskId: string,
    payload: unknown,
    opts: { idempotencyKey?: string; tags?: string[]; queue?: string; label?: string } = {}
  ): Promise<Result<TriggerResponse>> {
    const { label, ...rest } = opts;
    return this.post<TriggerResponse>(
      `/tasks/${taskId}/trigger`,
      { payload, ...rest },
      { label: label ?? "trigger", timeoutMs: 30_000 }
    );
  }

  batchTrigger(
    taskId: string,
    payloads: unknown[],
    timeoutMs = 120_000
  ): Promise<Result<{ batchId: string; total: number }>> {
    return this.post(`/tasks/${taskId}/batch-trigger`, { payloads }, { timeoutMs, label: "batch-trigger" });
  }

  run(runId: string): Promise<Result<{ run: RunSnapshot }>> {
    return this.get(`/runs/${runId}`, { label: "run-get" });
  }

  /** One page of the runs list: at most 1,000 rows, and `next` when there are more. */
  runs(query: string, label = "runs-list"): Promise<Result<{ runs: IndexRow[]; next?: string }>> {
    return this.get(`/runs?${query}`, { label, timeoutMs: 60_000 });
  }

  /**
   * Every row a runs query matches, read a page at a time: the list answers at
   * most 1,000 rows a request and hands back `next` to pass as `after`. Stops
   * after `maxRows` rows or at the first failed page, which it returns with
   * the rows read so far, so a caller can tell a short read from a short list.
   */
  async runsAll(
    query: string,
    label = "runs-list",
    maxRows = 250_000
  ): Promise<Result<{ runs: IndexRow[]; pages: number }>> {
    const rows: IndexRow[] = [];
    let after: string | undefined;
    let pages = 0;
    let ms = 0;
    for (;;) {
      const page = await this.runs(
        `${query}&limit=1000${after === undefined ? "" : `&after=${encodeURIComponent(after)}`}`,
        label
      );
      ms += page.ms;
      pages += 1;
      if (!page.ok || page.body === undefined) {
        return { ...page, ms, body: { runs: rows, pages } } as Result<{ runs: IndexRow[]; pages: number }>;
      }
      rows.push(...page.body.runs);
      after = page.body.next;
      if (after === undefined || rows.length >= maxRows) {
        return { ok: true, status: page.status, ms, body: { runs: rows, pages } };
      }
    }
  }

  batch(batchId: string, limit = 1): Promise<Result<BatchDetail>> {
    return this.get(`/batches/${batchId}?limit=${limit}`, { label: "batch-get", timeoutMs: 60_000 });
  }

  bulkStart(body: {
    kind: "cancel" | "replay";
    name?: string;
    runIds?: string[];
    filter?: Record<string, unknown>;
  }): Promise<Result<{ bulkId: string }>> {
    return this.post("/bulk", body, { label: "bulk-start", timeoutMs: 120_000 });
  }

  bulkGet(bulkId: string, limit = 1): Promise<Result<BulkDetail>> {
    return this.get(`/bulk/${bulkId}?limit=${limit}`, { label: "bulk-get", timeoutMs: 60_000 });
  }

  bulkConfirm(bulkId: string): Promise<Result<{ bulk: BulkRecord }>> {
    return this.post(`/bulk/${bulkId}/confirm`, undefined, { label: "bulk-confirm", timeoutMs: 60_000 });
  }

  queues(): Promise<Result<{ queues: QueueInfo[] }>> {
    return this.get("/queues", { label: "queues", timeoutMs: 60_000 });
  }

  metricsRuns(range = "6h"): Promise<Result<{ metrics: RunsMetrics }>> {
    return this.get(`/metrics/runs?range=${range}`, { label: "metrics-runs", timeoutMs: 60_000 });
  }

  metricsQueues(range = "6h"): Promise<Result<{ metrics: QueuesMetrics }>> {
    return this.get(`/metrics/queues?range=${range}`, { label: "metrics-queues", timeoutMs: 60_000 });
  }

  waitpoints(limit = 200): Promise<Result<{ waitpoints: WaitpointRow[] }>> {
    return this.get(`/waitpoints?limit=${limit}`, { label: "waitpoints", timeoutMs: 60_000 });
  }

  completeToken(tokenId: string, value: unknown): Promise<Result<{ completed: boolean }>> {
    return this.post(`/waitpoints/${tokenId}/complete`, value, { label: "waitpoint-complete" });
  }

  schedules(): Promise<Result<{ schedules: ScheduleRow[] }>> {
    return this.get("/schedules", { label: "schedules", timeoutMs: 60_000 });
  }

  alertActivity(limit = 100): Promise<Result<{ activity: AlertActivityRow[] }>> {
    return this.get(`/alerts/activity?limit=${limit}`, { label: "alert-activity", timeoutMs: 60_000 });
  }

  /**
   * Start the destroy walk. The route answers with a handle rather than a
   * summary, because the walk runs on its own object and its own alarm: this
   * call returns in milliseconds whatever the environment holds.
   */
  destroy(name: string, since = "90d"): Promise<Result<DestroyHandleRow>> {
    return this.post(
      `/environments/${encodeURIComponent(name)}/destroy`,
      { confirm: name, since, iKnowThisIsProduction: true },
      { label: "destroy", timeoutMs: 60_000 }
    );
  }

  /** How far the walk has got. 404 until something asks for one. */
  destroyStatus(name: string): Promise<Result<{ destroy: DestroyProgressRow }>> {
    return this.get(`/environments/${encodeURIComponent(name)}/destroy`, {
      label: "destroy-status",
      timeoutMs: 60_000,
    });
  }
}

/** What starting a destroy answers with. */
export interface DestroyHandleRow {
  environment: string;
  destroyId: string;
  status: "running" | "completed" | "failed";
  started: boolean;
}

/** One destroy as the status route reports it. */
export interface DestroyProgressRow {
  environment: string;
  destroyId: string;
  status: "running" | "completed" | "failed";
  phase: string;
  matched: number;
  destroyed: Record<string, number>;
  cursor?: string;
  ticks: number;
  error?: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
}

export interface TriggerResponse {
  runId: string;
  deduplicated: boolean;
  token: string;
}

export interface IndexRow {
  runId: string;
  /** When the run first entered the listing; the list's order and its since/until bound. */
  listedAt?: number;
  taskId: string;
  status: string;
  queue?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  attempts?: number;
  batchKey?: string;
  parentRunId?: string;
}

export interface RunSnapshot {
  id: string;
  taskId: string;
  status: string;
  output?: string;
  error?: { name?: string; message?: string } | string;
  runAttempts: number;
  steps: Array<{ id: string; kind: string; status: string; seq: number; attempts: number; resumeAt?: number }>;
  metadata?: Record<string, string>;
  batchId?: string;
  parentRunId?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface BatchProgress {
  batchId: string;
  parentRunId?: string;
  sealed: boolean;
  appended: number;
  total?: number;
  created: number;
  settled: number;
  succeeded: number;
  failed: number;
  canceled: number;
  done: boolean;
  notified: boolean;
  notifyAttempts: number;
  canceling?: boolean;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
}

export interface BatchDetail {
  batch: { batchId: string; status: string; total: number; created: number; settled: number };
  runs: IndexRow[];
  progress?: BatchProgress;
  source: string;
}

export interface BulkRecord {
  bulkId: string;
  kind: string;
  source: string;
  status: string;
  matched: number;
  done: number;
  skipped: number;
  failed: number;
  pending: number;
  resolvedSince?: number;
  resolvedUntil?: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

export interface BulkDetail {
  bulk: BulkRecord;
  members: Array<{ ordinal: number; runId: string; state: string; reason?: string; createdRunId?: string }>;
  cursor?: number;
}

export interface QueueInfo {
  name: string;
  pending: number;
  executing: number;
  parked: number;
  lanes: number;
  paused: boolean;
  concurrency?: number;
  shards: number;
}

export interface RunsMetrics {
  range: string;
  totals: Record<string, number>;
  tasks: Array<{ taskId: string; runs: number; sampled: number; p50?: number; p95?: number }>;
  series: Array<{ at: number; total: number }>;
  truncated: boolean;
}

export interface QueuesMetrics {
  range: string;
  queues: Array<{ name: string; shards: number; points: Array<{ at: number; pending: number; executing: number }> }>;
}

export interface WaitpointRow {
  tokenId: string;
  runId?: string;
  state: string;
  createdAt: number;
}

export interface ScheduleRow {
  id: string;
  taskId: string;
  everyMs?: number;
  active: boolean;
  nextTick?: number;
}

export interface AlertActivityRow {
  at?: number;
  event?: string;
  channel?: string;
  ok?: boolean;
  error?: string;
  [key: string]: unknown;
}

export const TERMINAL = new Set(["completed", "failed", "canceled"]);
export const isTerminal = (status: string): boolean => TERMINAL.has(status);

/** SuperJSON-encoded scalars arrive as `{"json": value}`. */
export function unwrapSuperjson(encoded: string | undefined): unknown {
  if (encoded === undefined) return undefined;
  try {
    return (JSON.parse(encoded) as { json?: unknown }).json;
  } catch {
    return undefined;
  }
}
