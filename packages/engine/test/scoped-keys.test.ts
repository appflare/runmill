/**
 * Keys below admin, app grants and expiry in the sign-in hub, and the rules
 * that make an app grant a boundary in the engine: the pool's runner sockets
 * bound to the app the handler authorized, runners keyed by app, placement by
 * the task's app, a grant's expiry closing a socket with 4001, and a
 * registry that refuses another owner's queue, a task id with `::`, a
 * `dataRole` that isn't a role, and a `connect:` URL for another app.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  appsDOName,
  authDOName,
  HEADERS,
  KEY_TOUCH_MS,
  keySessionGroup,
  poolDOName,
  SOCKET_REAUTH_CODE,
  type AppManifest,
  type AuthKeyInput,
  type AuthKeyPatch,
  type AuthKeyRecord,
  type AuthRecord,
  type AuthRowInput,
  type PoolAssignment,
  type PoolMessage,
  type RunId,
  type RunnerInstance,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
    RUNMILL_APPS: DurableObjectNamespace;
  }
}

interface AuthStub {
  authCreate(args: { env: string; now: number; rows: AuthRowInput[] }): Promise<{ ids?: string[]; refused?: string }>;
  authLookup(args: { env: string; now: number; hash: string }): Promise<AuthRecord | undefined>;
  authKeyCreate(args: { env: string; now: number; key: AuthKeyInput; caller?: { group?: string } }): Promise<{
    key: AuthKeyRecord;
    closed: boolean;
    hashes: string[];
    refused?: string;
  }>;
  authKeyLookup(args: { env: string; hash: string; now?: number }): Promise<AuthKeyRecord | undefined>;
  authKeyList(args: { env: string }): Promise<AuthKeyRecord[]>;
  authKeyUpdate(args: { env: string; now: number; id: string; patch: AuthKeyPatch }): Promise<
    { key: AuthKeyRecord; hash: string } | undefined
  >;
  authKeyRevoke(args: { env: string; now: number; id: string; by: string }): Promise<{ revoked: boolean }>;
  authBootstrap(args: { env: string }): Promise<{ closed: boolean }>;
}

let n = 0;
const newEnv = () => `scoped${++n}${crypto.randomUUID().slice(0, 6)}`;
const hub = (e: string) => env.RUNMILL.get(env.RUNMILL.idFromName(authDOName(e))) as unknown as AuthStub;
const T0 = 1_900_000_000_000;
const BY = JSON.stringify({ id: "env-key" });

const key = (hash: string, over: Partial<AuthKeyInput> = {}): AuthKeyInput => ({
  hash,
  name: "k",
  role: "admin",
  createdBy: BY,
  ...over,
});

const session = (hash: string, group: string): AuthRowInput => ({
  hash,
  kind: "browser",
  principal: JSON.stringify({ id: "key:x", role: "operator", login: "key" }),
  group,
  basis: JSON.stringify({ kind: "key" }),
  expiresAt: T0 + 86_400_000,
});

describe("keys below admin", () => {
  it("keep their role, grants and expiry, and only an admin key closes the bootstrap", async () => {
    const e = newEnv();
    const viewer = await hub(e).authKeyCreate({ env: e, now: T0, key: key("kv", { name: "support", role: "viewer" }) });
    expect(viewer.key).toMatchObject({ name: "support", role: "viewer" });
    expect(viewer.key.apps).toBeUndefined();
    expect(viewer.closed).toBe(false);
    expect((await hub(e).authBootstrap({ env: e })).closed).toBe(false);

    const app = await hub(e).authKeyCreate({
      env: e,
      now: T0 + 1,
      key: key("ko", { name: "billing", role: "operator", apps: ["billing"], expiresAt: T0 + 60_000 }),
    });
    expect(app.key).toMatchObject({ role: "operator", apps: ["billing"], expiresAt: T0 + 60_000 });
    expect((await hub(e).authBootstrap({ env: e })).closed).toBe(false);

    const every = await hub(e).authKeyCreate({ env: e, now: T0 + 2, key: key("ks", { role: "operator", apps: "*" }) });
    expect(every.key.apps).toBe("*");

    const admin = await hub(e).authKeyCreate({ env: e, now: T0 + 3, key: key("ka") });
    expect(admin.closed).toBe(true);
    expect((await hub(e).authKeyList({ env: e })).map((k) => k.role)).toEqual(["admin", "operator", "operator", "viewer"]);
  });

  it("refuses grants on a viewer or an admin key, and a role that isn't one", async () => {
    const e = newEnv();
    await expect(hub(e).authKeyCreate({ env: e, now: T0, key: key("a", { role: "viewer", apps: ["x"] }) })).rejects.toThrow(
      /at least operator/
    );
    await expect(hub(e).authKeyCreate({ env: e, now: T0, key: key("b", { role: "admin", apps: ["x"] }) })).rejects.toThrow(
      /every app grant/
    );
    await expect(
      hub(e).authKeyCreate({ env: e, now: T0, key: key("c", { role: "root" as never }) })
    ).rejects.toThrow(/viewer, operator or admin/);
    expect(await hub(e).authKeyList({ env: e })).toEqual([]);
  });

  it("stop working at their expiry, with the sessions they began, and are listed until revoked", async () => {
    const e = newEnv();
    const k = (await hub(e).authKeyCreate({ env: e, now: T0, key: key("kx", { role: "operator", expiresAt: T0 + 1_000 }) })).key;
    await hub(e).authCreate({ env: e, now: T0, rows: [session("sx", keySessionGroup(k.id))] });
    expect(await hub(e).authKeyLookup({ env: e, hash: "kx", now: T0 + 999 })).toBeDefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 999, hash: "sx" })).toBeDefined();
    expect(await hub(e).authKeyLookup({ env: e, hash: "kx", now: T0 + 1_000 })).toBeUndefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 1_000, hash: "sx" })).toBeUndefined();
    // No new session stands on an expired key.
    expect(await hub(e).authCreate({ env: e, now: T0 + 1_001, rows: [session("sy", keySessionGroup(k.id))] })).toEqual({
      refused: "revoked",
    });
    expect((await hub(e).authKeyList({ env: e })).map((r) => r.id)).toEqual([k.id]);
  });

  it("rename and re-expire with PATCH, and a revoked key can't be patched", async () => {
    const e = newEnv();
    const k = (await hub(e).authKeyCreate({ env: e, now: T0, key: key("kp", { role: "operator", apps: ["a"] }) })).key;
    const renamed = await hub(e).authKeyUpdate({ env: e, now: T0, id: k.id, patch: { name: "ci-old", expiresAt: T0 + 5 } });
    expect(renamed).toEqual({ hash: "kp", key: { ...k, name: "ci-old", expiresAt: T0 + 5 } });
    expect(await hub(e).authKeyLookup({ env: e, hash: "kp", now: T0 + 5 })).toBeUndefined();
    // Taking the expiry off brings it back; the grants were never touched.
    const back = await hub(e).authKeyUpdate({ env: e, now: T0 + 6, id: k.id, patch: { expiresAt: null } });
    expect(back?.key.expiresAt).toBeUndefined();
    expect((await hub(e).authKeyLookup({ env: e, hash: "kp", now: T0 + 6 }))?.apps).toEqual(["a"]);
    await hub(e).authKeyRevoke({ env: e, now: T0 + 7, id: k.id, by: BY });
    expect(await hub(e).authKeyUpdate({ env: e, now: T0 + 8, id: k.id, patch: { name: "x" } })).toBeUndefined();
    expect(await hub(e).authKeyUpdate({ env: e, now: T0 + 8, id: "k_nope", patch: { name: "x" } })).toBeUndefined();
  });

  it("move lastUsedAt at most once an hour", async () => {
    const e = newEnv();
    await hub(e).authKeyCreate({ env: e, now: T0, key: key("kl", { role: "viewer" }) });
    expect((await hub(e).authKeyLookup({ env: e, hash: "kl", now: T0 + 10 }))?.lastUsedAt).toBe(T0 + 10);
    expect((await hub(e).authKeyLookup({ env: e, hash: "kl", now: T0 + 10 + KEY_TOUCH_MS }))?.lastUsedAt).toBe(T0 + 10);
    expect((await hub(e).authKeyLookup({ env: e, hash: "kl", now: T0 + 11 + KEY_TOUCH_MS }))?.lastUsedAt).toBe(
      T0 + 11 + KEY_TOUCH_MS
    );
    expect((await hub(e).authKeyList({ env: e }))[0]?.lastUsedAt).toBe(T0 + 11 + KEY_TOUCH_MS);
  });
});

// The registry

interface AppsStub {
  registerApp(args: { env: string; manifest: AppManifest }): Promise<{ changed: boolean }>;
  removeApp(args: { env: string; app: string }): Promise<boolean>;
}
const appsHub = (e: string) => env.RUNMILL_APPS.get(env.RUNMILL_APPS.idFromName(appsDOName(e))) as unknown as AppsStub;
const app = (name: string, over: Partial<AppManifest> = {}): AppManifest => ({
  version: 1,
  app: name,
  url: `https://${name}.test/api/runmill`,
  tasks: [{ id: `${name}-task`, kind: "task", queue: `${name}-q`, hasSchema: false }],
  queues: {},
  ...over,
});

describe("the app registry, between apps", () => {
  it("gives a queue's settings one owner, the Worker or the first app, until that app is removed", async () => {
    const e = newEnv();
    // The fixture Worker declares `app-q` with a concurrency of 2: an app
    // may repeat that, and nothing else.
    await expect(appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { "app-q": { concurrency: 1 } } }) })).rejects.toThrow(
      /configured by the Worker/
    );
    await appsHub(e).registerApp({ env: e, manifest: app("w", { queues: { "app-q": { concurrency: 2 } } }) });
    await appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { shared: { concurrency: 3 } } }) });
    // The owner may change its own settings.
    await appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { shared: { concurrency: 4 } } }) });
    await expect(appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { shared: { concurrency: 9 } } }) })).rejects.toThrow(
      /declared by app "a"/
    );
    // Using the queue without settings is fine.
    await appsHub(e).registerApp({
      env: e,
      manifest: app("b", { tasks: [{ id: "b-task", kind: "task", queue: "shared", hasSchema: false }] }),
    });
    expect(await appsHub(e).removeApp({ env: e, app: "a" })).toBe(true);
    await appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { shared: { concurrency: 9 } } }) });
  });

  it("refuses a task id with ::, a dataRole that isn't a role, and a connect: URL of another app", async () => {
    const e = newEnv();
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("a", { tasks: [{ id: "x::y", kind: "task", queue: "q", hasSchema: false }] }) })
    ).rejects.toThrow(/hold no "::"/);
    await expect(
      appsHub(e).registerApp({
        env: e,
        manifest: app("a", { tasks: [{ id: "t", kind: "task", queue: "q", hasSchema: false, dataRole: "owner" as never }] }),
      })
    ).rejects.toThrow(/dataRole must be/);
    await expect(appsHub(e).registerApp({ env: e, manifest: app("a", { url: "connect:b" }) })).rejects.toThrow(/connect:a/);
    await appsHub(e).registerApp({ env: e, manifest: app("a", { url: "connect:a" }) });
  });
});

// The pool

interface PoolStub {
  fetch(req: Request): Promise<Response>;
  poolAssign(args: { env: string; runId: RunId; pass: number; ticket: string; taskId: string; app: string }): Promise<PoolAssignment>;
  listRunners(args: { env: string }): Promise<RunnerInstance[]>;
}
const pool = (e: string) => env.RUNMILL.get(env.RUNMILL.idFromName(poolDOName(e))) as unknown as PoolStub;

interface Socket {
  ws: WebSocket;
  messages: PoolMessage[];
  closed: Promise<number>;
}

/** A runner's control socket, opened as the handler forwards one. */
async function open(e: string, headers: Record<string, string>): Promise<Socket | Response> {
  const res = await pool(e).fetch(
    new Request(`https://pool/?env=${e}&pool=1`, { headers: { Upgrade: "websocket", ...headers } })
  );
  if (res.webSocket === null) return res;
  const ws = res.webSocket;
  ws.accept();
  const messages: PoolMessage[] = [];
  ws.addEventListener("message", (evt) => messages.push(JSON.parse(String(evt.data)) as PoolMessage));
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (evt) => resolve(evt.code)));
  return { ws, messages, closed };
}

const asSocket = (s: Socket | Response): Socket => {
  if (s instanceof Response) throw new Error(`expected a socket, got ${s.status}`);
  return s;
};

const register = (s: Socket, appName: string, instance: string, tasks: string[]) =>
  s.ws.send(JSON.stringify({ t: "register", app: appName, instance, capacity: 2, tasks }));

async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`never ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const RUN = "run_01jd8x2m5cf3vb9k0nqh7yzr4t" as RunId;

describe("the runner pool, between apps", () => {
  it("refuses a socket the handler authorized for no app", async () => {
    const e = newEnv();
    const res = await open(e, {});
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(403);
  });

  it("disconnects a runner that registers as another app than its socket's", async () => {
    const e = newEnv();
    const s = asSocket(await open(e, { [HEADERS.authorizedApp]: "billing" }));
    register(s, "reports", "r-1", ["reports-task"]);
    expect(await s.closed).toBe(1008);
    expect(s.messages.find((m) => m.t === "error")).toMatchObject({ message: expect.stringContaining('"billing"') });
    expect(await pool(e).listRunners({ env: e })).toEqual([]);
  });

  it("keys runners by app, so a reused instance id doesn't replace another app's runner", async () => {
    const e = newEnv();
    const billing = asSocket(await open(e, { [HEADERS.authorizedApp]: "billing" }));
    register(billing, "billing", "box-1", ["invoice"]);
    await until(() => billing.messages, (m) => m.some((x) => x.t === "registered"), "registered billing");
    const reports = asSocket(await open(e, { [HEADERS.authorizedApp]: "reports" }));
    register(reports, "reports", "box-1", ["invoice", "report"]);
    await until(() => reports.messages, (m) => m.some((x) => x.t === "registered"), "registered reports");
    const listed = await pool(e).listRunners({ env: e });
    expect(listed.map((r) => [r.app, r.instance]).sort()).toEqual([
      ["billing", "box-1"],
      ["reports", "box-1"],
    ]);
    // A pass of billing's task goes to billing's runner, though the reports
    // runner claims to serve the same task id.
    const placed = await pool(e).poolAssign({ env: e, runId: RUN, pass: 1, ticket: "t", taskId: "invoice", app: "billing" });
    expect(placed).toEqual({ assigned: true, instance: "box-1" });
    await until(() => billing.messages, (m) => m.some((x) => x.t === "assign"), "billing assigned");
    expect(reports.messages.some((m) => m.t === "assign")).toBe(false);
    // An app with no runner of its own waits, whoever lists the task.
    const waiting = await pool(e).poolAssign({ env: e, runId: RUN, pass: 2, ticket: "t", taskId: "invoice", app: "other" });
    expect(waiting).toMatchObject({ assigned: false, queued: true });
    billing.ws.close();
    reports.ws.close();
  });

  it("closes a runner socket with 4001 once its grant has expired, on its next message", async () => {
    const e = newEnv();
    const s = asSocket(
      await open(e, { [HEADERS.authorizedApp]: "billing", [HEADERS.until]: String(Date.now() + 300) })
    );
    register(s, "billing", "box-1", ["invoice"]);
    await until(() => s.messages, (m) => m.some((x) => x.t === "registered"), "registered");
    await new Promise((r) => setTimeout(r, 350));
    s.ws.send(JSON.stringify({ t: "heartbeat" }));
    expect(await s.closed).toBe(SOCKET_REAUTH_CODE);
    expect(await pool(e).listRunners({ env: e })).toEqual([]);
  });

  it("offers nothing to a runner whose grant expired, and closes it instead", async () => {
    const e = newEnv();
    const s = asSocket(
      await open(e, { [HEADERS.authorizedApp]: "billing", [HEADERS.until]: String(Date.now() + 300) })
    );
    register(s, "billing", "box-1", ["invoice"]);
    await until(() => s.messages, (m) => m.some((x) => x.t === "registered"), "registered");
    await new Promise((r) => setTimeout(r, 350));
    const placed = await pool(e).poolAssign({ env: e, runId: RUN, pass: 1, ticket: "t", taskId: "invoice", app: "billing" });
    expect(placed.assigned).toBe(false);
    expect(await s.closed).toBe(SOCKET_REAUTH_CODE);
    expect(s.messages.some((m) => m.t === "assign")).toBe(false);
  });
});
