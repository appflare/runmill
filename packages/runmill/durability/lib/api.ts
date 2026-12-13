/**
 * HTTP client for the Runmill admin API, written for a driver whose Worker is
 * about to be killed underneath it.
 *
 * Everything returns a discriminated result rather than throwing, because in
 * this campaign a failed request is data, not an error. When the process dies
 * mid-request the driver has to record "I asked for this and never learned
 * whether it happened", and that third state is the whole reason the model can
 * tell a lost run from a run that was never created.
 *
 * The fixture app runs in open mode (RUNMILL_ENV=dev, no RUNMILL_API_KEY), so
 * no credentials are sent. Adding an API key would only mean an Authorization
 * header here.
 */

export interface Ok<T> {
  ok: true;
  status: number;
  body: T;
}

export interface Failed {
  ok: false;
  /** Set when the server answered with a non-2xx. */
  status?: number;
  /** Set when the request never completed: connection refused, aborted, reset. */
  transport?: boolean;
  error: string;
  body?: unknown;
}

export type Result<T> = Ok<T> | Failed;

export interface RunSnapshotLike {
  id: string;
  taskId: string;
  status: string;
  output?: string;
  error?: { name?: string; message?: string } | string;
  runAttempts: number;
  steps: Array<{
    id: string;
    kind: string;
    status: string;
    seq: number;
    attempts: number;
    resumeAt?: number;
    tokenId?: string;
  }>;
  metadata?: Record<string, string>;
  idempotencyKey?: string;
  queueName?: string;
  batchId?: string;
  parentRunId?: string;
  replayOf?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface IndexRowLike {
  runId: string;
  taskId: string;
  status: string;
  queue?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  attempts?: number;
  batchKey?: string;
  tags?: string[];
}

export interface QueueInfoLike {
  name: string;
  pending: number;
  executing: number;
  parked: number;
  lanes: number;
  paused: boolean;
  concurrency?: number;
  shards: number;
}

export interface BatchProgressLike {
  total?: number;
  created: number;
  settled: number;
  succeeded: number;
  failed: number;
  canceled: number;
  sealed: boolean;
  appended: number;
  done: boolean;
  notified: boolean;
  notifyAttempts: number;
  canceling?: boolean;
}

export interface BatchDetailLike {
  batch: { batchId: string; status: string; total: number; created: number; settled: number };
  runs: IndexRowLike[];
  progress?: BatchProgressLike;
  source: string;
}

export interface BulkRecordLike {
  bulkId: string;
  kind: string;
  status: string;
  matched: number;
  pending: number;
  done: number;
  skipped: number;
  failed: number;
}

export interface BulkDetailLike {
  bulk: BulkRecordLike;
  members: Array<{ runId: string; state: string; createdRunId?: string; reason?: string }>;
  cursor?: number;
}

export interface ScheduleRowLike {
  id: string;
  taskId: string;
  everyMs?: number;
  cron?: string;
  active: boolean;
  nextTick?: number;
}

export class Api {
  constructor(
    readonly port: number,
    readonly mount = "/admin/runmill"
  ) {}

  get base(): string {
    return `http://127.0.0.1:${this.port}${this.mount}/api`;
  }

  async call<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 20_000
  ): Promise<Result<T>> {
    const url = path.startsWith("http") ? path : `${this.base}${path}`;
    try {
      const res = await fetch(url, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        // A non-API path returns the dashboard HTML with status 200, so a
        // body that will not parse is a routing mistake, not a server error.
        return { ok: false, status: res.status, error: `non-JSON response: ${text.slice(0, 120)}` };
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: `${method} ${path} -> ${res.status}`,
          body: parsed,
        };
      }
      return { ok: true, status: res.status, body: parsed as T };
    } catch (err) {
      return { ok: false, transport: true, error: `${method} ${path}: ${String(err)}` };
    }
  }

  get<T>(path: string, timeoutMs?: number): Promise<Result<T>> {
    return this.call<T>("GET", path, undefined, timeoutMs);
  }

  post<T>(path: string, body?: unknown, timeoutMs?: number): Promise<Result<T>> {
    return this.call<T>("POST", path, body, timeoutMs);
  }

  trigger(
    taskId: string,
    payload: unknown,
    opts: {
      idempotencyKey?: string;
      tags?: string[];
      queue?: string;
      delay?: string;
      concurrencyKey?: string;
    } = {},
    timeoutMs?: number
  ): Promise<Result<{ runId: string; deduplicated: boolean }>> {
    return this.post(`/tasks/${taskId}/trigger`, { payload, ...opts }, timeoutMs);
  }

  batchTrigger(
    taskId: string,
    payloads: unknown[],
    timeoutMs?: number
  ): Promise<Result<{ batchId: string; total: number }>> {
    return this.post(`/tasks/${taskId}/batch-trigger`, { payloads }, timeoutMs);
  }

  run(runId: string): Promise<Result<{ run: RunSnapshotLike }>> {
    return this.get(`/runs/${runId}`);
  }

  runs(query = "limit=1000&since=24h"): Promise<Result<{ runs: IndexRowLike[]; next?: string }>> {
    return this.get(`/runs?${query}`, 40_000);
  }

  /**
   * Every run the listing holds for `query` (filters only, no `limit`),
   * paged at the handler's ceiling of 1,000 a page. A page that fails fails
   * the whole listing: a partial one would read as runs that are missing.
   */
  async allRuns(query = "since=24h"): Promise<Result<{ runs: IndexRowLike[] }>> {
    const runs: IndexRowLike[] = [];
    let after: string | undefined;
    for (;;) {
      const cursor = after === undefined ? "" : `&after=${encodeURIComponent(after)}`;
      const page = await this.runs(`${query}&limit=1000${cursor}`);
      if (!page.ok) return page;
      runs.push(...page.body.runs);
      if (page.body.next === undefined) return { ok: true, status: page.status, body: { runs } };
      after = page.body.next;
    }
  }

  cancel(runId: string): Promise<Result<{ canceled: boolean }>> {
    return this.post(`/runs/${runId}/cancel`);
  }

  replay(runId: string): Promise<Result<{ runId: string }>> {
    return this.post(`/runs/${runId}/replay`);
  }

  batch(batchId: string): Promise<Result<BatchDetailLike>> {
    return this.get(`/batches/${batchId}?limit=500`, 40_000);
  }

  bulkStart(
    body: { kind: string; name?: string; runIds?: string[]; filter?: Record<string, unknown> }
  ): Promise<Result<{ bulkId: string }>> {
    return this.post(`/bulk`, body, 40_000);
  }

  bulkGet(bulkId: string): Promise<Result<BulkDetailLike>> {
    return this.get(`/bulk/${bulkId}?limit=500`, 40_000);
  }

  bulkConfirm(bulkId: string): Promise<Result<{ bulk: BulkRecordLike }>> {
    return this.post(`/bulk/${bulkId}/confirm`, undefined, 40_000);
  }

  queues(): Promise<Result<{ queues: QueueInfoLike[] }>> {
    return this.get(`/queues`, 40_000);
  }

  pauseQueue(name: string): Promise<Result<{ queue: QueueInfoLike }>> {
    return this.post(`/queues/${name}/pause`);
  }

  resumeQueue(name: string): Promise<Result<{ queue: QueueInfoLike }>> {
    return this.post(`/queues/${name}/resume`);
  }

  waitpoints(): Promise<Result<{ waitpoints: Array<{ tokenId: string; state: string; runId?: string }> }>> {
    return this.get(`/waitpoints?limit=500`, 40_000);
  }

  completeToken(tokenId: string, value: unknown): Promise<Result<{ completed: boolean }>> {
    return this.post(`/waitpoints/${tokenId}/complete`, value);
  }

  schedules(): Promise<Result<{ schedules: ScheduleRowLike[] }>> {
    return this.get(`/schedules`);
  }
}

/** SuperJSON-encoded scalars are `{"json": value}`. Unwrap without the dependency. */
export function unwrapSuperjson(encoded: string | undefined): unknown {
  if (encoded === undefined) return undefined;
  try {
    const parsed = JSON.parse(encoded) as { json?: unknown };
    return parsed.json;
  } catch {
    return undefined;
  }
}

export const TERMINAL = new Set(["completed", "failed", "canceled"]);
export const isTerminal = (status: string): boolean => TERMINAL.has(status);
