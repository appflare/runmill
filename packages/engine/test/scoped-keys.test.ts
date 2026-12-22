/**
 * Keys below admin, app grants and expiry in the sign-in hub, and the rules
 * that make an app grant a boundary in the engine: the pool's runner sockets
 * bound to the app the handler authorized, runners keyed by app, placement by
 * the task's app, a grant's expiry closing a socket with 4001, and a
 * registry that refuses another owner's queue, a task id with `::`, a
 * `dataRole` that isn't a role, and a `connect:` URL for another app.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { setCoupledWriteInjector } from "../src/test-hooks";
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
  authKeyUpdate(args: {
    env: string;
    now: number;
    id: string;
    patch: AuthKeyPatch;
    caller?: { group?: string; session?: string };
  }): Promise<{ key: AuthKeyRecord; hash: string } | { refused: string } | undefined>;
  authKeyRevoke(args: {
    env: string;
    now: number;
    id: string;
    by: string;
    caller?: { group?: string; session?: string };
  }): Promise<{ revoked: boolean; refused?: string }>;
  authList(args: { env: string; now: number }): Promise<AuthRecord[]>;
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
    expect(back !== undefined && "key" in back ? back.key.expiresAt : "refused").toBeUndefined();
    expect((await hub(e).authKeyLookup({ env: e, hash: "kp", now: T0 + 6 }))?.apps).toEqual(["a"]);
    await hub(e).authKeyRevoke({ env: e, now: T0 + 7, id: k.id, by: BY });
    expect(await hub(e).authKeyUpdate({ env: e, now: T0 + 8, id: k.id, patch: { name: "x" } })).toBeUndefined();
    expect(await hub(e).authKeyUpdate({ env: e, now: T0 + 8, id: "k_nope", patch: { name: "x" } })).toBeUndefined();
  });

  it("refuse an update or a revoke whose caller's key was revoked or expired a moment before", async () => {
    const e = newEnv();
    const target = (await hub(e).authKeyCreate({ env: e, now: T0, key: key("kt", { role: "viewer" }) })).key;
    const revokedCaller = (await hub(e).authKeyCreate({ env: e, now: T0, key: key("kc1") })).key;
    const expiringCaller = (await hub(e).authKeyCreate({ env: e, now: T0, key: key("kc2", { expiresAt: T0 + 10 }) })).key;
    await hub(e).authKeyRevoke({ env: e, now: T0 + 1, id: revokedCaller.id, by: BY });
    for (const caller of [revokedCaller, expiringCaller]) {
      const group = keySessionGroup(caller.id);
      expect(
        await hub(e).authKeyUpdate({ env: e, now: T0 + 20, id: target.id, patch: { name: "x" }, caller: { group } })
      ).toEqual({ refused: "revoked" });
      expect(await hub(e).authKeyRevoke({ env: e, now: T0 + 20, id: target.id, by: BY, caller: { group } })).toEqual({
        refused: "revoked",
      });
    }
    // An ended session is refused too.
    expect(
      await hub(e).authKeyRevoke({ env: e, now: T0 + 20, id: target.id, by: BY, caller: { session: "no-such-session" } })
    ).toEqual({ refused: "ended" });
    // The target is untouched, and a caller that stands goes through.
    expect((await hub(e).authKeyLookup({ env: e, hash: "kt", now: T0 + 20 }))?.name).toBe("k");
    const admin = (await hub(e).authKeyCreate({ env: e, now: T0, key: key("ka") })).key;
    expect(
      await hub(e).authKeyRevoke({ env: e, now: T0 + 20, id: target.id, by: BY, caller: { group: keySessionGroup(admin.id) } })
    ).toMatchObject({ revoked: true });
  });

  it("list no session of an expired key, and keep it gone when the expiry is lifted", async () => {
    const e = newEnv();
    const k = (await hub(e).authKeyCreate({ env: e, now: T0, key: key("kl2", { role: "operator", expiresAt: T0 + 100 }) })).key;
    await hub(e).authCreate({ env: e, now: T0, rows: [session("sl1", keySessionGroup(k.id)), session("sl2", keySessionGroup(k.id))] });
    expect(await hub(e).authList({ env: e, now: T0 + 50 })).toHaveLength(2);
    expect(await hub(e).authList({ env: e, now: T0 + 100 })).toHaveLength(0);
    await hub(e).authKeyUpdate({ env: e, now: T0 + 101, id: k.id, patch: { expiresAt: null } });
    expect(await hub(e).authLookup({ env: e, now: T0 + 102, hash: "sl1" })).toBeUndefined();
    expect(await hub(e).authList({ env: e, now: T0 + 102 })).toHaveLength(0);
  });

  it("end an expired key's sessions for good when its expiry is moved, though nothing listed them", async () => {
    const e = newEnv();
    const k = (await hub(e).authKeyCreate({ env: e, now: T0, key: key("kl3", { role: "operator", expiresAt: T0 + 100 }) })).key;
    await hub(e).authCreate({ env: e, now: T0, rows: [session("sl3", keySessionGroup(k.id))] });
    await hub(e).authKeyUpdate({ env: e, now: T0 + 200, id: k.id, patch: { expiresAt: T0 + 10_000 } });
    expect(await hub(e).authLookup({ env: e, now: T0 + 201, hash: "sl3" })).toBeUndefined();
    expect(await hub(e).authKeyLookup({ env: e, hash: "kl3", now: T0 + 201 })).toBeDefined();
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

/** Every row of the apps hub the registry writes: manifests, owners, and debts. */
async function hubRows(e: string): Promise<{ apps: Record<string, string>; owners: Record<string, string>; owed: string[] }> {
  return runInDurableObject(appsHub(e) as unknown as DurableObjectStub, async (_i, state) => {
    const sql = state.storage.sql;
    const has = (t: string) => sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, t).toArray().length > 0;
    return {
      apps: Object.fromEntries(sql.exec(`SELECT name, manifest FROM app_registry`).toArray().map((r) => [r.name, r.manifest])),
      owners: has("app_queue_owner")
        ? Object.fromEntries(sql.exec(`SELECT queue, app FROM app_queue_owner`).toArray().map((r) => [r.queue, r.app]))
        : {},
      owed: sql.exec(`SELECT key FROM _rm_meta WHERE key LIKE 'app_owed:%' ORDER BY key`).toArray().map((r) => String(r.key)),
    };
  }) as Promise<{ apps: Record<string, string>; owners: Record<string, string>; owed: string[] }>;
}

describe("the app registry, between apps", () => {
  it("gives a queue's settings one owner, the Worker or the first app, until that app is removed", async () => {
    const e = newEnv();
    // The fixture Worker declares `app-q` with a concurrency of 2: an app
    // may repeat that, and nothing else.
    await expect(appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { "app-q": { concurrency: 1 } } }) })).rejects.toThrow(
      /belongs to the Worker/
    );
    await appsHub(e).registerApp({ env: e, manifest: app("w", { queues: { "app-q": { concurrency: 2 } } }) });
    await appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { shared: { concurrency: 3 } } }) });
    // The owner may change its own settings.
    await appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { shared: { concurrency: 4 } } }) });
    await expect(appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { shared: { concurrency: 9 } } }) })).rejects.toThrow(
      /belongs to app "a"/
    );
    // Using the queue without settings is fine.
    await appsHub(e).registerApp({
      env: e,
      manifest: app("b", { tasks: [{ id: "b-task", kind: "task", queue: "shared", hasSchema: false }] }),
    });
    expect(await appsHub(e).removeApp({ env: e, app: "a" })).toBe(true);
    await appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { shared: { concurrency: 9 } } }) });
  });

  it("counts a task's own queueConfig as settings, against the Worker's queues and another app's", async () => {
    const e = newEnv();
    const task = (id: string, queue: string, queueConfig?: { concurrency?: number; shards?: number }) => ({
      id,
      kind: "task" as const,
      queue,
      hasSchema: false,
      ...(queueConfig === undefined ? {} : { queueConfig }),
    });
    // The Worker's declared queue, through a task's queueConfig.
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("a", { tasks: [task("a1", "app-q", { concurrency: 50, shards: 4 })] }) })
    ).rejects.toThrow(/belongs to the Worker/);
    // The same settings as the Worker's are a repeat, and accepted.
    await appsHub(e).registerApp({ env: e, manifest: app("a", { tasks: [task("a1", "app-q", { concurrency: 2 })] }) });
    // Another app's queue, through a task's queueConfig.
    await appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { "b-q": { concurrency: 1 } }, tasks: [task("b1", "b-q")] }) });
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("c", { tasks: [task("c1", "b-q", { concurrency: 50 })] }) })
    ).rejects.toThrow(/belongs to app "b"/);
    // A queueConfig is checked as any queue setting is.
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("c", { tasks: [task("c1", "c-q", { concurrency: 0 })] }) })
    ).rejects.toThrow(/concurrency must be a whole number/);
  });

  it("treats a queue with no settings as its user's: a Worker task's default queue, and an app's plain one", async () => {
    const e = newEnv();
    // `simple` is a Worker task of the fixture with no queue settings: its
    // default queue is its id, and the Worker owns it.
    await expect(appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { simple: { concurrency: 9 } } }) })).rejects.toThrow(
      /belongs to the Worker; app "a" can't declare settings/
    );
    // An app's plain named queue is the app's, though it declares nothing.
    await appsHub(e).registerApp({ env: e, manifest: app("first", { tasks: [{ id: "f1", kind: "task", queue: "plain", hasSchema: false }] }) });
    await expect(appsHub(e).registerApp({ env: e, manifest: app("later", { queues: { plain: { concurrency: 3 } } }) })).rejects.toThrow(
      /belongs to app "first"/
    );
    // An app that registered later and only uses the queue doesn't take it
    // from the app that declared it first.
    await appsHub(e).registerApp({ env: e, manifest: app("owner", { queues: { owned: { concurrency: 1 } } }) });
    await appsHub(e).registerApp({ env: e, manifest: app("user", { tasks: [{ id: "u1", kind: "task", queue: "owned", hasSchema: false }] }) });
    await appsHub(e).registerApp({ env: e, manifest: app("owner", { queues: { owned: { concurrency: 2 } } }) });
  });

  it("lets a declaration win over an earlier registration that only used nothing, whenever it came", async () => {
    const e = newEnv();
    const t = (id: string, queue: string) => ({ id, kind: "task" as const, queue, hasSchema: false });
    // `old` registers first, with no stake in `yq`.
    await appsHub(e).registerApp({ env: e, manifest: app("old") });
    // `young` declares `yq` and runs a task on it.
    await appsHub(e).registerApp({ env: e, manifest: app("young", { queues: { yq: { concurrency: 5 } }, tasks: [t("y1", "yq")] }) });
    // `old`, registered earlier, can't take the queue by declaring it now.
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("old", { queues: { yq: { concurrency: 1 } } }) })
    ).rejects.toThrow(/belongs to app "young"/);
    // Nor through a task's queueConfig.
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("old", { tasks: [{ ...t("o1", "yq"), queueConfig: { concurrency: 1 } }] }) })
    ).rejects.toThrow(/belongs to app "young"/);
    // `young` keeps its own queue.
    await appsHub(e).registerApp({ env: e, manifest: app("young", { queues: { yq: { concurrency: 6 } }, tasks: [t("y1", "yq")] }) });
    // `old` may use it without settings.
    await appsHub(e).registerApp({ env: e, manifest: app("old", { tasks: [t("o1", "yq")] }) });
  });

  it("gives a queue only used, never declared, to its earliest-registered user, then by name", async () => {
    const e = newEnv();
    const t = (id: string, queue: string) => ({ id, kind: "task" as const, queue, hasSchema: false });
    await appsHub(e).registerApp({ env: e, manifest: app("first", { tasks: [t("f1", "used")] }) });
    await appsHub(e).registerApp({ env: e, manifest: app("second", { tasks: [t("s1", "used")] }) });
    // Both only use it; the later one may not declare it.
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("second", { queues: { used: { concurrency: 2 } }, tasks: [t("s1", "used")] }) })
    ).rejects.toThrow(/belongs to app "first"/);
    // The earlier one may, and then its declaration wins.
    await appsHub(e).registerApp({ env: e, manifest: app("first", { queues: { used: { concurrency: 2 } }, tasks: [t("f1", "used")] }) });
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("second", { queues: { used: { concurrency: 3 } }, tasks: [t("s1", "used")] }) })
    ).rejects.toThrow(/belongs to app "first"/);
  });

  it("keeps a used queue its first user's: a later declaration by an earlier-registered app is refused", async () => {
    const e = newEnv();
    const t = (id: string, queue: string) => ({ id, kind: "task" as const, queue, hasSchema: false });
    await appsHub(e).registerApp({ env: e, manifest: app("pz-old") });
    // `pz-young` runs a task on its default queue, with no settings.
    await appsHub(e).registerApp({ env: e, manifest: app("pz-young", { tasks: [t("pz-y1", "pz-y1")] }) });
    // `pz-old`, registered earlier, can't take it by declaring it, either way.
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("pz-old", { queues: { "pz-y1": { concurrency: 1 } } }) })
    ).rejects.toThrow(/belongs to app "pz-young"/);
    await expect(
      appsHub(e).registerApp({ env: e, manifest: app("pz-old", { tasks: [{ ...t("o1", "pz-y1"), queueConfig: { concurrency: 1 } }] }) })
    ).rejects.toThrow(/belongs to app "pz-young"/);
    // Using it is fine, and doesn't block `pz-young` declaring it later.
    await appsHub(e).registerApp({ env: e, manifest: app("pz-old", { tasks: [t("o1", "pz-y1")] }) });
    await appsHub(e).registerApp({
      env: e,
      manifest: app("pz-young", { queues: { "pz-y1": { concurrency: 4 } }, tasks: [t("pz-y1", "pz-y1")] }),
    });
  });

  it("frees an app's queues when it is removed, or when it stops using one", async () => {
    const e = newEnv();
    const t = (id: string, queue: string) => ({ id, kind: "task" as const, queue, hasSchema: false });
    await appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { fq: { concurrency: 1 } }, tasks: [t("a1", "fq")] }) });
    await expect(appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { fq: { concurrency: 2 } } }) })).rejects.toThrow(
      /belongs to app "a"/
    );
    // Removed, and registered again: the queue went to nobody in between.
    await appsHub(e).removeApp({ env: e, app: "a" });
    await appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { fq: { concurrency: 2 } } }) });
    await expect(appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { fq: { concurrency: 1 } } }) })).rejects.toThrow(
      /belongs to app "b"/
    );
    // Dropped by a registration, and added back: whoever registers with it
    // in between takes it, which is the hazard of dropping a queue.
    await appsHub(e).registerApp({ env: e, manifest: app("b") });
    await appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { fq: { concurrency: 1 } } }) });
    await expect(appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { fq: { concurrency: 2 } } }) })).rejects.toThrow(
      /belongs to app "a"/
    );
  });

  it("gives one winner to registrations racing for an unowned queue", async () => {
    const e = newEnv();
    const results = await Promise.allSettled(
      ["r1", "r2", "r3"].map((name) => appsHub(e).registerApp({ env: e, manifest: app(name, { queues: { race: { concurrency: 1 } } }) }))
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").every((r) => /queue owned/.test(String((r as PromiseRejectedResult).reason)))).toBe(true);
  });

  it("ignores, and drops, an app's row for a queue the Worker now owns", async () => {
    const e = newEnv();
    // An app's row for `app-q`, as if it was recorded before the Worker declared the queue.
    await appsHub(e).registerApp({ env: e, manifest: app("early") });
    const raw = appsHub(e) as unknown as DurableObjectStub;
    await runInDurableObject(raw, async (_i, state) => {
      state.storage.sql.exec(`INSERT INTO app_queue_owner (queue, app, since) VALUES ('app-q', 'early', 1)`);
    });
    // The Worker's rules apply: another app may repeat its settings, not change them.
    await appsHub(e).registerApp({ env: e, manifest: app("late", { queues: { "app-q": { concurrency: 2 } } }) });
    await expect(appsHub(e).registerApp({ env: e, manifest: app("late", { queues: { "app-q": { concurrency: 3 } } }) })).rejects.toThrow(
      /belongs to the Worker/
    );
    const rows = await runInDurableObject(raw, async (_i, state) =>
      state.storage.sql.exec(`SELECT queue FROM app_queue_owner WHERE queue = 'app-q'`).toArray()
    );
    expect(rows).toEqual([]);
  });

  it("fills the owner record of a hub from before it, declarers first, then users, each by first registration and name", async () => {
    const e = newEnv();
    const t = (id: string, queue: string) => ({ id, kind: "task" as const, queue, hasSchema: false });
    await appsHub(e).registerApp({ env: e, manifest: app("user-first", { tasks: [t("u1", "shared-used")] }) });
    await appsHub(e).registerApp({ env: e, manifest: app("dec-a", { queues: { both: { concurrency: 1 } }, tasks: [t("d1", "shared-used")] }) });
    await appsHub(e).registerApp({ env: e, manifest: app("dec-b") });
    const raw = appsHub(e) as unknown as DurableObjectStub;
    // As a hub from before the record: no table, and two apps that both
    // declared `both` (which the old rules let a Worker queue's repeat do),
    // registered at the same time so the name breaks the tie.
    await runInDurableObject(raw, async (_i, state) => {
      state.storage.sql.exec(`DROP TABLE app_queue_owner`);
      const b = JSON.stringify(app("dec-b", { queues: { both: { concurrency: 1 } } }));
      state.storage.sql.exec(`UPDATE app_registry SET manifest = ?, registered_at = 50 WHERE name = 'dec-b'`, b);
      state.storage.sql.exec(`UPDATE app_registry SET registered_at = 50 WHERE name = 'dec-a'`);
      state.storage.sql.exec(`UPDATE app_registry SET registered_at = 10 WHERE name = 'user-first'`);
      await state.storage.sync();
    });
    // A new instance, so the hub reads its tables afresh.
    await runInDurableObject(raw, async (_i, state) => {
      try {
        state.abort("forget the table list");
      } catch {
        // abort() throws once it has scheduled the reset.
      }
    }).catch(() => {});
    // The next registration fills the record first. A call that meets the
    // instance being reset is refused with its reason, and asks again.
    for (let attempt = 0; ; attempt++) {
      try {
        await appsHub(e).registerApp({ env: e, manifest: app("newcomer") });
        break;
      } catch (err) {
        if (attempt > 20 || !String(err).includes("forget the table list")) throw err;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    const owners = await runInDurableObject(appsHub(e) as unknown as DurableObjectStub, async (_i, state) =>
      Object.fromEntries(
        state.storage.sql.exec(`SELECT queue, app FROM app_queue_owner ORDER BY queue`).toArray().map((r) => [r.queue, r.app])
      )
    );
    // `both`: two declarers at the same time, the first by name wins.
    // `shared-used`: used only, the earliest-registered user wins.
    expect(owners).toMatchObject({ both: "dec-a", "shared-used": "user-first" });
    await expect(appsHub(e).registerApp({ env: e, manifest: app("dec-b", { queues: { both: { concurrency: 1 } } }) })).rejects.toThrow(
      /belongs to app "dec-a"/
    );
  });

  it("refuses queues that aren't an object", async () => {
    const e = newEnv();
    for (const queues of [null, [], "q"]) {
      await expect(appsHub(e).registerApp({ env: e, manifest: app("a", { queues: queues as never }) })).rejects.toThrow(
        /queues must be an object/
      );
    }
    await appsHub(e).registerApp({ env: e, manifest: { ...app("a"), queues: undefined as never } });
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

  it("refuses a task queue that isn't a non-empty string, and writes nothing", async () => {
    const e = newEnv();
    // Some other registration first, so the hub has its tables.
    await appsHub(e).registerApp({ env: e, manifest: app("other") });
    const before = await hubRows(e);
    for (const queue of [null, "", 7, {}]) {
      const bad = { id: "a1", kind: "task" as const, queue: queue as never, hasSchema: false, queueConfig: { concurrency: 1 } };
      await expect(
        appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { "a-q": { concurrency: 1 } }, tasks: [bad] }) })
      ).rejects.toThrow(/queue must be a non-empty string/);
    }
    expect(await hubRows(e)).toEqual(before);
  });

  it("runs a task that names no queue on its id, and stores it named", async () => {
    const e = newEnv();
    const task = { id: "nq1", kind: "task" as const, hasSchema: false, queueConfig: { concurrency: 1 } };
    await appsHub(e).registerApp({ env: e, manifest: app("a", { tasks: [task as never] }) });
    const rows = await hubRows(e);
    expect(rows.owners).toEqual({ nq1: "a" });
    expect((JSON.parse(rows.apps.a!) as AppManifest).tasks[0]?.queue).toBe("nq1");
    // The id is the queue, so another app can't declare its settings.
    await expect(appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { nq1: { concurrency: 2 } } }) })).rejects.toThrow(
      /belongs to app "a"/
    );
  });

  it("leaves the hub as it was when a registration's writes fail part way", async () => {
    const e = newEnv();
    const t = (id: string, queue: string) => ({ id, kind: "task" as const, queue, hasSchema: false });
    await appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { fq: { concurrency: 1 } }, tasks: [t("a1", "fq")] }) });
    const before = await hubRows(e);
    setCoupledWriteInjector((args) => (args.env === e && args.site === "app-register" ? new Error("injected: registering") : undefined));
    try {
      // A change that would release `fq` and claim `gq`, and a new app.
      await expect(
        appsHub(e).registerApp({ env: e, manifest: app("a", { queues: { gq: { concurrency: 1 } }, tasks: [t("a1", "gq")] }) })
      ).rejects.toThrow(/injected/);
      await expect(
        appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { hq: { concurrency: 1 } }, tasks: [t("b1", "hq")] }) })
      ).rejects.toThrow(/injected/);
    } finally {
      setCoupledWriteInjector(undefined);
    }
    expect(await hubRows(e)).toEqual(before);
    // The hub still works, and `fq` is still a's.
    await expect(appsHub(e).registerApp({ env: e, manifest: app("b", { queues: { fq: { concurrency: 2 } } }) })).rejects.toThrow(
      /belongs to app "a"/
    );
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
