/**
 * The wire protocol between the engine and an app that hosts task code.
 *
 * A pass is one invocation of the task body. The engine POSTs a `PassBegin`
 * to the app's route and reads the response as a stream of `PassFrame`
 * lines, one JSON object per line. Every frame lands in the same tables the
 * in-Worker executor writes, so the dashboard shows an app-hosted pass the way
 * it shows any other. The app reaches the engine's API over HTTP for the few
 * things that need an answer, authenticated with the pass ticket.
 *
 * Nothing here depends on a runtime: it is used by the Durable Object, by the
 * Node.js and edge adapters, and by tests that run both halves in one isolate.
 */
import type { Role } from "./redact";
import type { LogLevel, MemoEntry, ReplayOutcome, RetryOptions, SpanEvent } from "./replay/types";
import type { SerializedError } from "./serialize";
import type { QueueConfig } from "./do/runmill";

export const PROTOCOL_VERSION = 1;

/** Header names the engine and app exchange. Lowercase, as `Headers` reports them. */
export const HEADERS = {
  /** `t=<epoch ms>,v1=<hex hmac>` over `${t}.${body}`. */
  signature: "x-runmill-signature",
  run: "x-runmill-run",
  pass: "x-runmill-pass",
  /** Per-pass secret an app presents on the engine's pass routes. */
  ticket: "x-runmill-ticket",
  env: "x-runmill-env",
  /** App identity an app-side trigger carries, so the engine can find its manifest. */
  app: "x-runmill-app",
  appUrl: "x-runmill-app-url",
  appDeployment: "x-runmill-app-deployment",
  appBypass: "x-runmill-app-bypass",
  sdk: "x-runmill-sdk",
  /**
   * On a live-tail upgrade the handler forwards: the epoch ms at which the
   * socket must authenticate again. Set by the handler only, never passed
   * through from a client.
   */
  until: "x-runmill-until",
  /**
   * On a run stream upgrade the handler forwards: `full` or `redacted`, what
   * the socket may be sent (see `viewOf`). Set by the handler only; a missing
   * or unknown value is `redacted`.
   */
  view: "x-runmill-view",
  /**
   * On a runner's control socket the handler forwards: the app it authorized
   * the socket for, which is the only app the runner may register as. Set by
   * the handler only, never passed through from a client.
   */
  authorizedApp: "x-runmill-authorized-app",
} as const;

/**
 * The close code of a live-tail socket whose deadline (`HEADERS.until`) has
 * passed. A client reconnects, which authenticates again.
 */
export const SOCKET_REAUTH_CODE = 4001;

/** Vercel's deployment protection bypass header. */
export const VERCEL_BYPASS_HEADER = "x-vercel-protection-bypass";

/** Body type of a pass response. */
export const FRAME_CONTENT_TYPE = "application/x-ndjson";

/** One task an app serves, as its manifest describes it. */
export interface AppTaskManifest {
  id: string;
  kind: "task" | "schedule";
  /** Queue the task dispatches through. Defaults to the task id. */
  queue: string;
  /** Limits declared on that queue by this task, in engine units. */
  queueConfig?: QueueConfig;
  retry?: RetryOptions;
  hasSchema: boolean;
  /**
   * The lowest role that sees this task's run data. Absent from an older
   * SDK's manifest, which gets the environment's default.
   */
  dataRole?: Role;
  schedule?: {
    cron?: string;
    everyMs?: number;
    timezone?: string;
    /**
     * What the schedule's `enabled` predicate answered for the engine's
     * environment: the predicate is app code, so the app runs it and sends
     * the answer. `false` stores the schedule inactive. Absent when the
     * schedule has no predicate, which arms it.
     */
    active?: boolean;
  };
}

/** What an app tells the engine about itself. Contains no secrets. */
export interface AppManifest {
  version: 1;
  /** App name. Task ids are unique across the apps of one environment. */
  app: string;
  /** Absolute URL of the app's Runmill route. */
  url: string;
  deploymentId?: string;
  branch?: string;
  sdk?: string;
  tasks: AppTaskManifest[];
  /** Every queue the app's tasks declared, merged. */
  queues: Record<string, QueueConfig>;
}

/** An app as the engine's registry lists it. */
export interface AppRecord {
  app: string;
  url: string;
  deploymentId?: string;
  branch?: string;
  sdk?: string;
  tasks: AppTaskManifest[];
  registeredAt: number;
  updatedAt: number;
  /** True when a Vercel protection bypass secret is on file for the app. */
  hasBypass: boolean;
  /**
   * True while a registration that changed the manifest has not confirmed
   * the steps that follow it: pushing queue limits, arming schedules, and
   * waking the runs parked for its tasks. The next registration of the app
   * does them again.
   */
  settling?: boolean;
}

/** Where a task lives, resolved from the registry. */
export interface AppTaskRoute {
  app: string;
  url: string;
  deploymentId?: string;
  bypass?: string;
  task: AppTaskManifest;
}

/** Everything an app needs to run one pass. */
export interface PassBegin {
  version: 1;
  runId: string;
  pass: number;
  attempt: number;
  ticket: string;
  taskId: string;
  /** SuperJSON payload, with any spilled value already resolved. */
  payload: string;
  /** Memo entries, with any spilled result already resolved. */
  memo: MemoEntry[];
  runAttempts: number;
  runInfo: {
    id: string;
    taskId: string;
    queue: string;
    createdAt: number;
    tags: string[];
    idempotencyKey?: string;
    concurrencyKey?: string;
    rootId?: string;
    env: string;
    /** The schedule tick the run is for, in epoch ms. Absent on a run no schedule made. */
    schedule?: {
      id: string;
      key: string;
      externalId?: string;
      scheduledAt: number;
      lastScheduledAt?: number;
      timezone?: string;
    };
  };
  initialMetadata: Record<string, string>;
  /** Engine clock at dispatch. Tests move it; the app follows the offset. */
  now: number;
}

export type PassFrame =
  | { t: "hello"; deploymentId?: string; region?: string; sdk?: string; deadline?: number; instance?: string }
  /**
   * A memo write. `at` is the app's clock when it was made, which is when the
   * execution it settles ended: the engine closes that execution's span in
   * the same write.
   */
  | { t: "step"; entry: MemoEntry; at: number }
  | { t: "span"; span: SpanEvent }
  | { t: "log"; level: LogLevel; message: string; data?: string }
  | { t: "metadata"; op: "set" | "append"; key: string; value: string }
  | { t: "stream"; stream: string; index: number; data: string }
  | { t: "stream-end"; stream: string; count: number }
  | { t: "heartbeat" }
  /** The pass is staying alive inside the wait recorded under `key`. */
  | { t: "waiting"; key: string }
  /** The resident wait under `key` is over and the body is running again. */
  | { t: "resumed"; key: string }
  | { t: "outcome"; outcome: ReplayOutcome };

/** What the engine answers when a resident pass polls for a wait. */
export type WaitPollResult =
  | { state: "completed"; result?: string }
  | { state: "failed"; error: SerializedError }
  /** Still waiting; poll again. */
  | { state: "pending" }
  /** The pass is no longer the run's live session, or the run is over. Stop. */
  | { state: "detach" };

/**
 * Latest session of a run, as a snapshot reports it. `queued` is a pass
 * waiting for a connected runner with free capacity.
 */
export type RunSessionState = "dispatching" | "queued" | "attached" | "ended" | "lost" | "failed";

/** True while a session may still attach or report frames. */
export const isLiveSessionState = (state: RunSessionState): boolean =>
  state === "dispatching" || state === "queued" || state === "attached";

/**
 * Manifest URL prefix of an app whose runners connect to the engine instead
 * of being called at a URL. `connect:<app>`.
 */
export const CONNECT_URL_PREFIX = "connect:";

export interface RunSessionInfo {
  pass: number;
  attempt: number;
  app: string;
  appUrl: string;
  deploymentId?: string;
  region?: string;
  /** Connected runner instance that took the pass, when one did. */
  instance?: string;
  state: RunSessionState;
  dispatchedAt: number;
  attachedAt?: number;
  lastSeenAt: number;
  endedAt?: number;
  error?: string;
}

const encoder = new TextEncoder();

export function encodeFrame(frame: PassFrame): string {
  return JSON.stringify(frame) + "\n";
}

/** Decode a newline-delimited frame stream as it arrives. */
export async function* readFrames(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<PassFrame, void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line.length > 0) yield JSON.parse(line) as PassFrame;
      }
    }
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail.length > 0) yield JSON.parse(tail) as PassFrame;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Secret the engine signs app requests with, and the app signs its own with.
 * `RUNMILL_SIGNING_KEY` wins, then `RUNMILL_API_KEY`. With neither, only a
 * keyless open-mode setup (`open`) signs with a shared placeholder, which is
 * what open mode means; anywhere else that would be no secret at all, so it
 * throws {@link MissingProtocolSecretError}.
 */
export function protocolSecret(vars: Record<string, unknown>, opts: { open: boolean; envKey?: boolean }): string {
  const explicit = vars.RUNMILL_SIGNING_KEY;
  // `auth.envKey: false` takes the env key out of signing as well as out of
  // signing in (design §3.5): a signing key equal to it is the env key.
  if (opts.envKey === false && typeof explicit === "string" && explicit.length > 0 && explicit === vars.RUNMILL_API_KEY) {
    throw new MissingProtocolSecretError(
      "Set RUNMILL_SIGNING_KEY to a secret of its own: with auth.envKey false, it may not equal RUNMILL_API_KEY."
    );
  }
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  if (opts.envKey === false) {
    throw new MissingProtocolSecretError(
      "Set RUNMILL_SIGNING_KEY: with auth.envKey false, RUNMILL_API_KEY no longer signs requests between the engine and an app."
    );
  }
  const apiKey = vars.RUNMILL_API_KEY;
  if (typeof apiKey === "string" && apiKey.length > 0) return apiKey;
  if (opts.open) return OPEN_MODE_SECRET;
  throw new MissingProtocolSecretError();
}

/** The placeholder secret of keyless open mode. */
export const OPEN_MODE_SECRET = "runmill-open-mode";

/** Neither `RUNMILL_SIGNING_KEY` nor `RUNMILL_API_KEY` is set outside open mode. */
export class MissingProtocolSecretError extends Error {
  constructor(message?: string) {
    super(
      message ??
        "Set RUNMILL_SIGNING_KEY or RUNMILL_API_KEY: requests between the engine and an app are signed " +
          "with one of them, and only a keyless local setup may go without."
    );
    this.name = "MissingProtocolSecretError";
  }
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
  let hex = "";
  for (const b of sig) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** Sign a request body. The timestamp bounds replay of a captured request. */
export async function signPayload(secret: string, body: string, ts = Date.now()): Promise<string> {
  return `t=${ts},v1=${await hmac(secret, `${ts}.${body}`)}`;
}

/** Five minutes, matching the tolerance other signed-webhook schemes use. */
export const SIGNATURE_TOLERANCE_MS = 300_000;

export async function verifySignature(
  secret: string,
  body: string,
  header: string | null | undefined,
  opts: { toleranceMs?: number; now?: number } = {}
): Promise<boolean> {
  if (!header) return false;
  const parts = Object.fromEntries(
    header.split(",").map((part) => {
      const eq = part.indexOf("=");
      return [part.slice(0, eq).trim(), part.slice(eq + 1).trim()];
    })
  ) as Record<string, string>;
  const ts = Number(parts.t);
  const given = parts.v1;
  if (!Number.isFinite(ts) || !given) return false;
  const now = opts.now ?? Date.now();
  if (Math.abs(now - ts) > (opts.toleranceMs ?? SIGNATURE_TOLERANCE_MS)) return false;
  const expected = await hmac(secret, `${ts}.${body}`);
  return fixedTimeEqual(expected, given);
}

/**
 * Whether two strings are equal, in time that depends on their length only,
 * so how long a comparison takes says nothing about how much of a secret a
 * guess got right. For signatures and pass tickets.
 */
export function fixedTimeEqual(expected: string, given: string): boolean {
  if (expected.length !== given.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  }
  return diff === 0;
}

/** A per-pass secret. Presented by the app on the engine's pass routes. */
export function newTicket(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** Stable hash of a manifest, so a trigger can name the version it was built from. */
export async function manifestHash(manifest: AppManifest): Promise<string> {
  const canonical = JSON.stringify({
    app: manifest.app,
    url: manifest.url,
    deploymentId: manifest.deploymentId,
    tasks: [...manifest.tasks].sort((a, b) => a.id.localeCompare(b.id)),
    queues: Object.fromEntries(Object.entries(manifest.queues).sort(([a], [b]) => a.localeCompare(b))),
  });
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(canonical)));
  let hex = "";
  for (const b of digest.subarray(0, 12)) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** What a connected runner sends on its control socket. */
export type RunnerMessage =
  | {
      t: "register";
      app: string;
      instance: string;
      /** Passes this instance runs at once. */
      capacity: number;
      /** Task ids it serves, from its manifest. */
      tasks: string[];
      sdk?: string;
    }
  | { t: "heartbeat" };

/** What the engine sends a connected runner on its control socket. */
export type PoolMessage =
  | { t: "registered"; instance: string }
  | { t: "assign"; runId: string; pass: number; ticket: string; taskId: string; env: string }
  | { t: "error"; message: string };

/** First message the run object sends on an executor socket. */
export type ExecutorMessage = { t: "begin"; begin: PassBegin };

/** A connected runner as the pool lists it. */
export interface RunnerInstance {
  instance: string;
  app: string;
  capacity: number;
  inFlight: number;
  tasks: string[];
  sdk?: string;
  connectedAt: number;
}

/** What the pool answers when a run asks for a runner. */
export type PoolAssignment =
  | { assigned: true; instance: string }
  | { assigned: false; queued: true; reason: string };
