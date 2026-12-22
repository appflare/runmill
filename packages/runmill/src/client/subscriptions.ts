import type { RunId } from "@runmill/engine";
/**
 * Framework-independent realtime subscriptions used by `runmill/react`.
 * They connect to the handler's WebSocket routes, apply an initial snapshot
 * and later updates, then expose `subscribe` and `getSnapshot` for
 * `useSyncExternalStore`. Browsers send scoped tokens in the query string
 * because the WebSocket constructor cannot set an Authorization header.
 */
import superjson from "superjson";
import type {
  IndexRow,
  MemoEntry,
  RunCodeVersions,
  RunDriftRecord,
  RunInterruptedPass,
  RunPendingVersionInfo,
  Role,
  RunStatus,
  SerializedError,
} from "@runmill/engine";

/** Run data after SuperJSON decoding. */
export interface PublicRun<O = unknown> {
  id: string;
  taskId: string;
  status: RunStatus;
  /** Decoded output (completed only). */
  output?: O;
  error?: SerializedError;
  metadata: Record<string, unknown>;
  tags: string[];
  steps: MemoEntry[];
  /** Run this one replays, set when the run was started by a replay. */
  replayOf?: RunId;
  /**
   * Code the run's passes ran on: the first, the latest, and every change in
   * between. Absent when no pass reported a version.
   */
  version?: RunCodeVersions;
  /** Replay drift findings, oldest first. Absent when no pass drifted. */
  drift?: RunDriftRecord[];
  /**
   * Since when a `pending-version` run has waited for its task to be served
   * again. Absent for every other status.
   */
  pendingVersion?: RunPendingVersionInfo;
  /**
   * Passes that ended without settling, oldest first. Absent for a run with
   * none.
   */
  interrupted?: RunInterruptedPass[];
  /** The lowest role that sees this run's data, as it was stamped when the run was created. */
  dataRole?: Role;
  /**
   * Present when the caller's role is below the run's `dataRole`: the
   * fields withheld, such as `"payload"`, `"output"`, `"error.message"`,
   * `"steps.result"`, `"metadata"` and `"streams"`. Those fields are
   * absent (`output` undefined, `metadata` empty, errors carry their name
   * only), whatever their types say. A token, or an admin, is never sent a
   * redacted run.
   */
  redacted?: readonly string[];
  /** For a redacted run: the metadata keys, without their values. */
  metadataKeys?: string[];
}

export interface RunSubscriptionState<O = unknown> {
  run?: PublicRun<O>;
  /** Chunks keyed by stream name and placed at their recorded indexes. */
  streams: Record<string, string[]>;
  error?: Error;
}

export interface TagSubscriptionState {
  runs: IndexRow[];
  error?: Error;
}

/**
 * Opens a WebSocket from an HTTP or HTTPS URL. Tests and non-browser
 * runtimes may provide their own implementation.
 */
export type ConnectFn = (url: string) => Promise<WebSocket> | WebSocket;

const browserConnect: ConnectFn = (url) => {
  // Resolve relative base URLs, such as "/admin/runmill", against the page.
  const origin =
    (globalThis as { location?: { origin?: string } }).location?.origin ?? "http://localhost";
  const abs = new URL(url, origin);
  abs.protocol = abs.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(abs.toString());
};

function wsUrl(base: string, path: string, token?: string): string {
  const joined = `${base.replace(/\/+$/, "")}${path}`;
  return token === undefined
    ? joined
    : `${joined}${joined.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

/**
 * The close code of a live tail whose deadline passed: a socket opened with a
 * session or a key must authenticate again within 15 minutes. Reconnecting
 * does that. A socket opened with a public token has no deadline and never
 * sees it.
 */
export const REAUTH_CLOSE_CODE = 4001;

/**
 * A subscription's socket was closed by the server with `code`. On a `4001`
 * a subscription reconnects by itself unless `reconnect` is `false`, so this
 * reaches a caller only then, or when reconnecting couldn't authenticate.
 */
export class SubscriptionClosedError extends Error {
  override readonly name = "SubscriptionClosedError";
  constructor(readonly code: number) {
    super(code === REAUTH_CLOSE_CODE ? "the live tail must authenticate again" : `the live tail closed (${code})`);
  }
}

export interface SubscriptionOptions {
  baseUrl: string;
  accessToken?: string;
  /**
   * Opens the socket. Called again on every reconnect, so one that adds a
   * credential (a key in a header, say) authenticates again each time.
   */
  connect?: ConnectFn;
  /**
   * Reconnect when the server asks the stream to authenticate again (a
   * `4001` close, at the latest 15 minutes after a socket opened with a key
   * or a session). Default `true`: the subscription opens a new socket the
   * same way, which authenticates again and starts from a fresh snapshot.
   * It gives up, and reports `SubscriptionClosedError`, when the new socket
   * closes with `4001` before its snapshot arrives (the credential no longer
   * works) or can't be opened. `false` reports every `4001` instead.
   */
  reconnect?: boolean;
}

interface WireEvent {
  type: string;
  seq?: number;
  run?: unknown;
  runs?: IndexRow[];
  status?: RunStatus;
  output?: string;
  error?: SerializedError;
  key?: string;
  value?: string;
  stream?: string;
  index?: number;
  data?: string;
  count?: number;
  runId?: RunId;
}

const tryParse = (json: string | undefined): unknown =>
  json === undefined ? undefined : superjson.parse(json);

export function decodeRun<O>(raw: unknown): PublicRun<O> {
  const snap = raw as {
    id: string;
    taskId: string;
    status: RunStatus;
    output?: string;
    error?: SerializedError;
    metadata: Record<string, string>;
    tags: string[];
    steps: MemoEntry[];
    replayOf?: RunId;
    version?: RunCodeVersions;
    drift?: RunDriftRecord[];
    pendingVersion?: RunPendingVersionInfo;
    interrupted?: RunInterruptedPass[];
    dataRole?: Role;
    redacted?: readonly string[];
    metadataKeys?: string[];
  };
  const metadata: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(snap.metadata ?? {})) metadata[k] = tryParse(v);
  return {
    id: snap.id,
    taskId: snap.taskId,
    status: snap.status,
    output: tryParse(snap.output) as O | undefined,
    error: snap.error,
    metadata,
    tags: snap.tags ?? [],
    steps: snap.steps ?? [],
    replayOf: snap.replayOf,
    // Plain JSON on the wire, so they pass through as they are.
    ...(snap.version === undefined ? {} : { version: snap.version }),
    ...(snap.drift === undefined ? {} : { drift: snap.drift }),
    ...(snap.pendingVersion === undefined ? {} : { pendingVersion: snap.pendingVersion }),
    ...(snap.interrupted === undefined ? {} : { interrupted: snap.interrupted }),
    ...(snap.dataRole === undefined ? {} : { dataRole: snap.dataRole }),
    ...(snap.redacted === undefined ? {} : { redacted: snap.redacted }),
    ...(snap.metadataKeys === undefined ? {} : { metadataKeys: snap.metadataKeys }),
  };
}

abstract class Subscription<State> {
  #listeners = new Set<() => void>();
  #ws: WebSocket | undefined;
  #closed = false;
  #reconnect: boolean;
  protected state: State;

  constructor(initial: State, opts: { reconnect?: boolean } = {}) {
    this.state = initial;
    this.#reconnect = opts.reconnect !== false;
  }

  /** Register a listener and return its unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): State => this.state;

  protected emit(next: State): void {
    this.state = next;
    for (const l of this.#listeners) l();
  }

  protected async open(url: string, connect: ConnectFn): Promise<void> {
    try {
      const ws = await connect(url);
      if (this.#closed) {
        ws.close();
        return;
      }
      this.#ws = ws;
      // Whether this socket's snapshot arrived: a socket closed for its
      // deadline before then was refused at once, and reconnecting again
      // would only loop.
      let snapshot = false;
      ws.addEventListener("message", (evt) => {
        try {
          const event = JSON.parse(String((evt as MessageEvent).data)) as WireEvent;
          if (event.type === "snapshot") snapshot = true;
          this.apply(event);
        } catch {
          // Ignore malformed frames and keep the subscription open.
        }
      });
      // A socket this subscription replaced, or closed, reports nothing.
      ws.addEventListener("error", () => {
        if (!this.#closed && this.#ws === ws) this.fail(new Error("websocket error"));
      });
      // Only a deadline's close is acted on: the subscription opens a new
      // socket, which authenticates again, or reports it.
      ws.addEventListener("close", (evt) => {
        const code = (evt as CloseEvent).code;
        if (this.#closed || code !== REAUTH_CLOSE_CODE || this.#ws !== ws) return;
        if (this.#reconnect && snapshot) {
          void this.open(url, connect);
          return;
        }
        this.fail(new SubscriptionClosedError(code));
      });
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  protected abstract apply(event: WireEvent): void;
  protected abstract fail(error: Error): void;

  close(): void {
    this.#closed = true;
    this.#ws?.close();
    this.#listeners.clear();
  }
}

export class RunSubscription<O = unknown> extends Subscription<RunSubscriptionState<O>> {
  constructor(runId: RunId, opts: SubscriptionOptions) {
    super({ streams: {} }, opts);
    void this.open(
      wsUrl(opts.baseUrl, `/api/runs/${encodeURIComponent(runId)}/stream`, opts.accessToken),
      opts.connect ?? browserConnect
    );
  }

  protected apply(event: WireEvent): void {
    if (event.type === "snapshot" && event.run !== undefined) {
      const run = decodeRun<O>(event.run);
      const streams: Record<string, string[]> = {};
      for (const [name, chunks] of Object.entries(
        (event.run as { streams?: Record<string, string[]> }).streams ?? {}
      )) {
        streams[name] = [...chunks];
      }
      this.emit({ ...this.state, run, streams });
      return;
    }
    const run = this.state.run;
    if (!run) return; // Updates require the initial snapshot.
    switch (event.type) {
      case "status":
        this.emit({
          ...this.state,
          run: {
            ...run,
            status: event.status ?? run.status,
            output: event.output !== undefined ? (tryParse(event.output) as O) : run.output,
            error: event.error ?? run.error,
          },
        });
        return;
      case "metadata":
        if (event.key === undefined) return;
        this.emit({
          ...this.state,
          run: { ...run, metadata: { ...run.metadata, [event.key]: tryParse(event.value) } },
        });
        return;
      case "metadata-append": {
        // The frame carries only the appended element. Mirror the engine:
        // an absent key becomes a one-element list, a scalar becomes a
        // two-element list.
        if (event.key === undefined) return;
        const current = run.metadata[event.key];
        const appended = tryParse(event.value);
        const next =
          current === undefined
            ? [appended]
            : Array.isArray(current)
              ? [...current, appended]
              : [current, appended];
        this.emit({
          ...this.state,
          run: { ...run, metadata: { ...run.metadata, [event.key]: next } },
        });
        return;
      }
      case "stream": {
        if (event.stream === undefined || event.index === undefined) return;
        const chunks = [...(this.state.streams[event.stream] ?? [])];
        chunks[event.index] = event.data ?? "";
        this.emit({ ...this.state, streams: { ...this.state.streams, [event.stream]: chunks } });
        return;
      }
      case "stream-end": {
        if (event.stream === undefined || event.count === undefined) return;
        const chunks = (this.state.streams[event.stream] ?? []).slice(0, event.count);
        this.emit({ ...this.state, streams: { ...this.state.streams, [event.stream]: chunks } });
        return;
      }
    }
  }

  protected fail(error: Error): void {
    this.emit({ ...this.state, error });
  }
}

export class TagSubscription extends Subscription<TagSubscriptionState> {
  constructor(tag: string, opts: SubscriptionOptions) {
    super({ runs: [] }, opts);
    void this.open(
      wsUrl(opts.baseUrl, `/api/tags/${encodeURIComponent(tag)}/stream`, opts.accessToken),
      opts.connect ?? browserConnect
    );
  }

  protected apply(event: WireEvent): void {
    if (event.type === "snapshot" && event.runs !== undefined) {
      this.emit({ ...this.state, runs: [...event.runs] });
      return;
    }
    if (event.type === "run" && event.run !== undefined) {
      const row = event.run as IndexRow;
      const rest = this.state.runs.filter((r) => r.runId !== row.runId);
      rest.push(row);
      // Newest listed first, as the tag's listing and snapshot are.
      rest.sort((a, b) => b.listedAt - a.listedAt || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0));
      this.emit({ ...this.state, runs: rest });
      return;
    }
    if (event.type === "remove" && event.runId !== undefined) {
      // Remove runs deleted by retention from the live list.
      this.emit({ ...this.state, runs: this.state.runs.filter((r) => r.runId !== event.runId) });
    }
  }

  protected fail(error: Error): void {
    this.emit({ ...this.state, error });
  }
}
