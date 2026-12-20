/**
 * What a pass running in an app needs from the engine, over HTTP with the
 * pass ticket: a once step's start, children, batches, and the poll a
 * resident wait makes. Shared
 * by the route handler and by connected runners.
 */
import {
  HEADERS,
  parseDuration,
  type BatchOutcomePageRaw,
  type DurationInput,
  type PassBegin,
  type PassHost,
  type ResidentWaitHost,
  type WaitPollResult,
} from "@runmill/engine";
import { engineError, engineFetch, type AppConfig } from "../app";

export interface PassLinks {
  host: PassHost;
  residentWait: ResidentWaitHost | undefined;
}

/** Milliseconds a pass may stay inside a wait, from the `residentWaits` option. */
export function residentBudget(option: DurationInput | false | undefined): number {
  return option === false ? 0 : parseDuration(option ?? "5s");
}

export function passLinks(app: AppConfig, begin: PassBegin, residentMs: number): PassLinks {
  const pass = (path: string, init: RequestInit & { headers?: Record<string, string> }) =>
    engineFetch(app, `/api/runs/${encodeURIComponent(begin.runId)}/passes/${begin.pass}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), [HEADERS.ticket]: begin.ticket },
    });
  const call = async (path: string, init: RequestInit & { headers?: Record<string, string> }) => {
    const res = await pass(path, init);
    if (!res.ok) throw await engineError(res, `engine call ${path}`);
    return res;
  };
  return {
    host: {
      commitStart: async (entry) => {
        await call("/starts", { method: "POST", body: JSON.stringify({ entry }) });
      },
      spawnChildren: async (items) => {
        await call("/children", { method: "POST", body: JSON.stringify({ items }) });
      },
      createBatch: async ({ batchId, members, waitToken }) => {
        await call("/batches", { method: "POST", body: JSON.stringify({ batchId, members, waitToken }) });
      },
      readBatchOutcomes: async (batchId, query) => {
        const params = new URLSearchParams();
        if (query.cursor !== undefined) params.set("cursor", String(query.cursor));
        if (query.limit !== undefined) params.set("limit", String(query.limit));
        const res = await call(`/batches/${encodeURIComponent(batchId)}/outcomes?${params}`, { method: "GET" });
        return (await res.json()) as BatchOutcomePageRaw;
      },
    },
    residentWait:
      residentMs <= 0
        ? undefined
        : {
            maxMs: residentMs,
            poll: async (key, timeoutMs, signal) => {
              const res = await pass(`/wait/${encodeURIComponent(key)}?timeout=${timeoutMs}`, {
                method: "GET",
                signal,
              });
              if (res.status === 409) return { state: "detach" };
              if (!res.ok) {
                // Parks the wait rather than failing the run; say why.
                const err = await engineError(res, "polling a wait");
                console.warn(`[runmill] resident wait parked: ${err.message}`);
                throw err;
              }
              return (await res.json()) as WaitPollResult;
            },
          },
  };
}
