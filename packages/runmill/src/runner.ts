/**
 * A connected runner: a process that dials the engine and takes passes,
 * instead of being called at a URL. Use it for machines that have no
 * address the engine can reach, or a fleet the engine should place work on
 * by capacity: three GPU boxes each running `connect()` are three instances
 * of one app, and the engine hands each pass to the one with room.
 *
 * The runner holds one control socket to the environment's pool. For each
 * pass it is handed, it opens a second socket straight to the run object,
 * receives the pass, runs it with the same executor `serve()` uses, and
 * writes the frames back over that socket. Everything a task does is
 * identical to a task served over HTTP.
 */
import {
  runPass,
  type ExecutorMessage,
  type PoolMessage,
  type RunnerMessage,
} from "@runmill/engine";
import { engineError, engineFetch, processEnv, resolveAppConfig, type AppConfig } from "./app";
import { withRunmill, runTaskBody } from "./context";
import { passLinks, residentBudget } from "./serve/host";
import { SDK_VERSION, type ServeOptions } from "./serve/index";
import { buildManifest, collectTasks, refuseAppRetention, registrationEnv } from "./serve/manifest";

/** The little a runner needs from a WebSocket, so a test can supply one. */
export interface RunnerSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (data: string) => void): void;
  onClose(handler: () => void): void;
}

export interface ConnectOptions<Env = Record<string, unknown>>
  extends Omit<ServeOptions<Env>, "appUrl"> {
  /** Name of this instance. Defaults to a random id. */
  instance?: string;
  /** Passes this instance runs at once. Defaults to 1. */
  capacity?: number;
  /** Opens a WebSocket to an HTTP URL. Defaults to the global WebSocket. */
  socket?: (url: string) => Promise<RunnerSocket>;
  /** Called when the control socket connects, reconnects, or fails. */
  onStatus?: (status: RunnerStatus) => void;
}

export type RunnerStatus =
  | { state: "connected"; instance: string }
  | { state: "disconnected"; retryInMs: number; error?: string }
  | { state: "closed" };

export interface Runner {
  readonly instance: string;
  /** Passes running right now. */
  readonly inFlight: number;
  /** Resolves when the first registration succeeds. */
  ready(): Promise<void>;
  /** Stop taking passes, abort the ones running, and disconnect. */
  close(): Promise<void>;
}

async function defaultSocket(url: string): Promise<RunnerSocket> {
  const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!WS) throw new Error("runmill connect: no WebSocket in this runtime; pass a `socket` option");
  const ws = new WS(url.replace(/^http/, "ws"));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error(`could not connect to ${url}`)), { once: true });
  });
  return {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    onMessage: (handler) =>
      ws.addEventListener("message", (event) => {
        const data = (event as MessageEvent).data;
        handler(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
      }),
    onClose: (handler) => ws.addEventListener("close", () => handler()),
  };
}

const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

export function connect<Env = Record<string, unknown>>(opts: ConnectOptions<Env>): Runner {
  const handles = collectTasks(opts.tasks);
  refuseAppRetention(handles);
  const byId = new Map(handles.map((h) => [h.id, h]));
  const instance = opts.instance ?? `runner-${crypto.randomUUID().slice(0, 8)}`;
  const capacity = Math.max(1, Math.floor(opts.capacity ?? 1));
  const socketFactory = opts.socket ?? defaultSocket;
  const residentMs = residentBudget(opts.residentWaits);

  const vars = (): Record<string, unknown> => {
    const base = { ...processEnv(), ...((opts.env as Record<string, unknown> | undefined) ?? {}) };
    if (opts.url) base.RUNMILL_URL = opts.url;
    if (opts.apiKey) base.RUNMILL_API_KEY = opts.apiKey;
    if (opts.app) base.RUNMILL_APP = opts.app;
    if (opts.fetch) base.RUNMILL_FETCH = opts.fetch;
    return base;
  };
  const config = (): AppConfig => {
    const app = resolveAppConfig(vars());
    if (!app) {
      throw new Error(
        "runmill connect: RUNMILL_URL is not set. Point it at the engine's mount and set RUNMILL_API_KEY."
      );
    }
    return app;
  };

  let closed = false;
  let control: RunnerSocket | undefined;
  let attempt = 0;
  let inFlight = 0;
  const running = new Set<AbortController>();
  /** The passes `running` holds, by environment, run and pass number. */
  const taken = new Set<string>();
  let resolveReady!: () => void;
  const ready = new Promise<void>((r) => (resolveReady = r));

  const register = async (app: AppConfig): Promise<void> => {
    const env = await registrationEnv(app, handles);
    const manifest = buildManifest(
      handles,
      { app: app.app, url: `connect:${app.app}`, deploymentId: app.deploymentId, branch: app.branch, sdk: SDK_VERSION },
      env
    );
    const res = await engineFetch(app, "/api/apps", {
      method: "PUT",
      body: JSON.stringify({ manifest }),
    });
    if (!res.ok) throw await engineError(res, `registering app "${app.app}"`);
  };

  const runnerToken = async (app: AppConfig): Promise<string> => {
    const res = await engineFetch(app, "/api/tokens", {
      method: "POST",
      body: JSON.stringify({ scope: `runner:${app.app}`, expiresIn: "24h" }),
    });
    if (!res.ok) throw await engineError(res, "minting a runner token");
    return ((await res.json()) as { token: string }).token;
  };

  /** Take one pass: open the executor socket, run the body, stream frames. */
  const take = async (app: AppConfig, assignment: Extract<PoolMessage, { t: "assign" }>): Promise<void> => {
    // The pool can hand this runner a pass it is already running (an
    // assignment resent after its reply was lost). Running it twice would
    // race two copies of the body, and a once step's start would rest on
    // the engine's refusal alone.
    const passKey = `${assignment.env}/${assignment.runId}/${assignment.pass}`;
    if (taken.has(passKey)) return;
    taken.add(passKey);
    const abort = new AbortController();
    running.add(abort);
    inFlight += 1;
    let socket: RunnerSocket | undefined;
    try {
      socket = await socketFactory(
        `${app.url}/api/runs/${encodeURIComponent(assignment.runId)}/execute?pass=${assignment.pass}&ticket=${encodeURIComponent(assignment.ticket)}`
      );
      const begin = await new Promise<ExecutorMessage["begin"]>((resolve, reject) => {
        socket!.onMessage((data) => {
          try {
            const message = JSON.parse(data) as ExecutorMessage;
            if (message.t === "begin") resolve(message.begin);
          } catch {
            // Not for us.
          }
        });
        socket!.onClose(() => {
          abort.abort();
          reject(new Error("the run closed the executor socket before the pass began"));
        });
      });
      const handle = byId.get(begin.taskId);
      if (!handle) {
        throw new Error(`this runner does not serve task "${begin.taskId}"`);
      }
      const links = passLinks(app, begin, residentMs);
      const v = vars();
      const { body, done } = withRunmill(v, undefined, () =>
        runPass({
          begin,
          run: (payload, ctx) => runTaskBody(ctx, payload, (p, c) => handle.def.run(p, c)),
          retry: handle.def.retry,
          env: v as Env,
          hello: { instance, region: opts.region, sdk: SDK_VERSION, deploymentId: app.deploymentId },
          deadline: opts.maxRuntime === undefined ? undefined : Date.now() + residentBudget(opts.maxRuntime),
          signal: abort.signal,
          residentWait: links.residentWait,
          host: links.host,
        })
      );
      const reader = body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        if (abort.signal.aborted) break;
        socket.send(decoder.decode(value, { stream: true }));
      }
      await done;
    } catch (err) {
      if (!abort.signal.aborted) {
        console.warn(`[runmill] pass ${assignment.runId}/${assignment.pass} failed: ${err instanceof Error ? err.message : err}`);
      }
    } finally {
      running.delete(abort);
      taken.delete(passKey);
      inFlight -= 1;
      try {
        socket?.close(1000, "pass ended");
      } catch {
        // Already closed.
      }
    }
  };

  const dial = async (): Promise<void> => {
    if (closed) return;
    let app: AppConfig;
    try {
      app = config();
      await register(app);
      const token = await runnerToken(app);
      const socket = await socketFactory(
        `${app.url}/api/connect?app=${encodeURIComponent(app.app)}&token=${encodeURIComponent(token)}`
      );
      control = socket;
      const hello: RunnerMessage = {
        t: "register",
        app: app.app,
        instance,
        capacity,
        tasks: handles.map((h) => h.id),
        sdk: SDK_VERSION,
      };
      socket.send(JSON.stringify(hello));
      const heartbeat = setInterval(() => {
        const beat: RunnerMessage = { t: "heartbeat" };
        try {
          socket.send(JSON.stringify(beat));
        } catch {
          // The close handler reconnects.
        }
      }, 15_000);
      socket.onMessage((data) => {
        let message: PoolMessage;
        try {
          message = JSON.parse(data) as PoolMessage;
        } catch {
          return;
        }
        if (message.t === "registered") {
          attempt = 0;
          opts.onStatus?.({ state: "connected", instance });
          resolveReady();
        } else if (message.t === "assign") {
          if (!closed) void take(app, message);
        } else if (message.t === "error") {
          console.warn(`[runmill] runner "${instance}": ${message.message}`);
        }
      });
      socket.onClose(() => {
        clearInterval(heartbeat);
        control = undefined;
        if (closed) return;
        const retryInMs = RECONNECT_MS[Math.min(attempt, RECONNECT_MS.length - 1)]!;
        attempt += 1;
        opts.onStatus?.({ state: "disconnected", retryInMs });
        setTimeout(() => void dial(), retryInMs);
      });
    } catch (err) {
      if (closed) return;
      const retryInMs = RECONNECT_MS[Math.min(attempt, RECONNECT_MS.length - 1)]!;
      attempt += 1;
      opts.onStatus?.({
        state: "disconnected",
        retryInMs,
        error: err instanceof Error ? err.message : String(err),
      });
      setTimeout(() => void dial(), retryInMs);
    }
  };

  void dial();

  return {
    instance,
    get inFlight() {
      return inFlight;
    },
    ready: () => ready,
    close: async () => {
      closed = true;
      for (const abort of running) abort.abort();
      try {
        control?.close(1000, "runner closed");
      } catch {
        // Already closed.
      }
      opts.onStatus?.({ state: "closed" });
    },
  };
}
