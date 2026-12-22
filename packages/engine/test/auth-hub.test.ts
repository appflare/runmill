/**
 * The sign-in hub (`${env}:auth:hub`) and the live-tail deadline.
 *
 * The hub stores sessions and sign-in links by the hash of their secret, with
 * the principal and basis as JSON it does not read beyond a principal's id.
 * The handler passes its own clock, so expiry is checked here against `now`.
 *
 * A live-tail socket opened with a deadline (`x-runmill-until`) is closed
 * with 4001 at the first frame or message past it, and sent nothing after.
 */
import { env, runInDurableObject } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  AUTH_TOUCH_MS,
  authDOName,
  HEADERS,
  runDOName,
  SOCKET_REAUTH_CODE,
  tagDOName,
  CLOUDFLARE_SESSION_GROUP,
  keySessionGroup,
  type AuthBootstrap,
  type AuthKeyInput,
  type AuthKeyRecord,
  type AuthRecord,
  type AuthRowInput,
  type RunId,
  type RunSnapshot,
} from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    RUNMILL: DurableObjectNamespace;
  }
}

interface AuthStub {
  // Typed loosely, so the many cases that create rows can read `ids`; a
  // refusal carries `refused` and no `ids`, which the cases that expect one
  // compare whole.
  authCreate(args: {
    env: string;
    now: number;
    rows: AuthRowInput[];
    end?: string;
    parent?: string;
    close?: { by: string; reason: "jwt" | "access" };
  }): Promise<{
    ids: string[];
    hashes?: string[];
    refused?: "revoked" | "closed" | "ended";
  }>;
  authExchange(args: {
    env: string;
    now: number;
    link: string;
    bases: string[];
    session: { hash: string; expiresAt: number; userAgent?: string };
    end?: string;
  }): Promise<AuthRecord | undefined>;
  authLookup(args: { env: string; now: number; hash: string }): Promise<AuthRecord | undefined>;
  authRevoke(args: { env: string; hash?: string; id?: string; group?: string; principal?: string }): Promise<{
    hashes: string[];
  }>;
  authList(args: { env: string; now: number; principal?: string }): Promise<AuthRecord[]>;
  authBootstrap(args: { env: string }): Promise<AuthBootstrap>;
  authCloseBootstrap(args: { env: string; now: number; by: string }): Promise<{ closed: boolean; hashes: string[] }>;
  authCloudflareLogin(args: {
    env: string;
    now: number;
    verifier: string;
    spentUntil: number;
    rows: AuthRowInput[];
  }): Promise<{ ids: string[] } | { refused: "closed" | "spent" }>;
  // Loosely typed like `authCreate`: a refusal carries `refused` alone.
  authKeyCreate(args: {
    env: string;
    now: number;
    key: AuthKeyInput;
    caller?: { group?: string; session?: string };
  }): Promise<{
    key: AuthKeyRecord;
    closed: boolean;
    hashes: string[];
    refused?: "revoked" | "closed" | "ended";
  }>;
  authKeyLookup(args: { env: string; hash: string; now?: number }): Promise<AuthKeyRecord | undefined>;
  authKeyList(args: { env: string }): Promise<AuthKeyRecord[]>;
  authKeyRevoke(args: { env: string; now: number; id: string; by: string }): Promise<{
    revoked: boolean;
    hash?: string;
    hashes: string[];
  }>;
}

let n = 0;
const newEnv = () => `authhub${++n}${crypto.randomUUID().slice(0, 6)}`;
const hub = (e: string) => env.RUNMILL.get(env.RUNMILL.idFromName(authDOName(e))) as unknown as AuthStub;
const T0 = 1_900_000_000_000;

const BASIS = JSON.stringify({ kind: "env-key" });

const row = (hash: string, over: Partial<AuthRowInput> = {}): AuthRowInput => ({
  hash,
  kind: "browser",
  principal: JSON.stringify({ id: "env-key", role: "admin" }),
  group: "env-key",
  basis: BASIS,
  expiresAt: T0 + 60_000,
  ...over,
});

describe("the sign-in hub", () => {
  it("finds a session by its hash until it expires, and never a link", async () => {
    const e = newEnv();
    const { ids } = await hub(e).authCreate({ env: e, now: T0, rows: [row("a"), row("l", { kind: "link" })] });
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^s_/);
    expect(await hub(e).authLookup({ env: e, now: T0 + 1, hash: "a" })).toMatchObject({
      id: ids[0],
      kind: "browser",
      group: "env-key",
      createdAt: T0,
    });
    expect(await hub(e).authLookup({ env: e, now: T0 + 1, hash: "l" })).toBeUndefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 60_000, hash: "a" })).toBeUndefined();
    // An expired row is deleted by the lookup that finds it so.
    expect(await hub(e).authLookup({ env: e, now: T0, hash: "a" })).toBeUndefined();
  });

  it("ends an idle CLI session, and moves its idle deadline only when lastSeenAt is stale", async () => {
    const e = newEnv();
    await hub(e).authCreate({
      env: e,
      now: T0,
      rows: [row("c", { kind: "cli", idleMs: 3 * AUTH_TOUCH_MS, expiresAt: T0 + 100 * AUTH_TOUCH_MS })],
    });
    const fresh = await hub(e).authLookup({ env: e, now: T0 + 1_000, hash: "c" });
    expect(fresh).toMatchObject({ lastSeenAt: T0, idleUntil: T0 + 3 * AUTH_TOUCH_MS });
    const touched = await hub(e).authLookup({ env: e, now: T0 + 2 * AUTH_TOUCH_MS, hash: "c" });
    expect(touched).toMatchObject({ lastSeenAt: T0 + 2 * AUTH_TOUCH_MS, idleUntil: T0 + 5 * AUTH_TOUCH_MS });
    expect(await hub(e).authLookup({ env: e, now: T0 + 5 * AUTH_TOUCH_MS, hash: "c" })).toBeUndefined();
  });

  it("spends a link once, into a browser session with the link's principal", async () => {
    const e = newEnv();
    const principal = JSON.stringify({ id: "env-key", role: "admin", name: "laptop" });
    await hub(e).authCreate({ env: e, now: T0, rows: [row("old"), row("link", { kind: "link", principal })] });
    const made = await hub(e).authExchange({
      env: e,
      now: T0 + 1,
      link: "link",
      bases: [BASIS],
      session: { hash: "new", expiresAt: T0 + 50_000, userAgent: "ua" },
      end: "old",
    });
    expect(made).toMatchObject({ kind: "browser", principal, userAgent: "ua", expiresAt: T0 + 50_000 });
    expect(await hub(e).authLookup({ env: e, now: T0 + 2, hash: "new" })).toMatchObject({ id: made!.id });
    // The session it replaced is gone, and the link is spent.
    expect(await hub(e).authLookup({ env: e, now: T0 + 2, hash: "old" })).toBeUndefined();
    expect(
      await hub(e).authExchange({ env: e, now: T0 + 3, link: "link", bases: [BASIS], session: { hash: "again", expiresAt: T0 + 9 } })
    ).toBeUndefined();
  });

  it("refuses an expired link, and a session's hash as a link", async () => {
    const e = newEnv();
    await hub(e).authCreate({ env: e, now: T0, rows: [row("s"), row("l", { kind: "link", expiresAt: T0 + 10 })] });
    const exchange = (link: string) =>
      hub(e).authExchange({ env: e, now: T0 + 10, link, bases: [BASIS], session: { hash: `x-${link}`, expiresAt: T0 + 99 } });
    expect(await exchange("l")).toBeUndefined();
    expect(await exchange("s")).toBeUndefined();
    // The session stays: only a link is spent by an exchange.
    expect(await hub(e).authLookup({ env: e, now: T0 + 10, hash: "s" })).toBeDefined();
  });

  it("answers a retried create or exchange with what the first call made, once", async () => {
    const e = newEnv();
    const first = await hub(e).authCreate({ env: e, now: T0, rows: [row("a"), row("l", { kind: "link" })] });
    const again = await hub(e).authCreate({ env: e, now: T0 + 5, rows: [row("a"), row("l", { kind: "link" })] });
    expect(again.ids).toEqual(first.ids);
    expect(await hub(e).authLookup({ env: e, now: T0 + 6, hash: "a" })).toMatchObject({ id: first.ids[0], createdAt: T0 });

    const exchange = () =>
      hub(e).authExchange({ env: e, now: T0 + 7, link: "l", bases: [BASIS], session: { hash: "s", expiresAt: T0 + 9_000 } });
    const made = await exchange();
    expect(made).toMatchObject({ kind: "browser" });
    // The link is spent, but the retry finds the session the first call created.
    expect(await exchange()).toEqual(made);
    expect(await hub(e).authList({ env: e, now: T0 + 8 })).toHaveLength(2);
  });

  it("ends a session from a link by the link's ceiling, when that is sooner", async () => {
    const e = newEnv();
    await hub(e).authCreate({
      env: e,
      now: T0,
      rows: [row("capped", { kind: "link", sessionUntil: T0 + 1_000 }), row("free", { kind: "link" })],
    });
    const exchange = (link: string) =>
      hub(e).authExchange({ env: e, now: T0 + 1, link, bases: [BASIS], session: { hash: `s-${link}`, expiresAt: T0 + 50_000 } });
    expect(await exchange("capped")).toMatchObject({ expiresAt: T0 + 1_000 });
    expect(await exchange("free")).toMatchObject({ expiresAt: T0 + 50_000 });
  });

  it("spends a link whose basis the handler no longer accepts, and changes nothing else", async () => {
    const e = newEnv();
    await hub(e).authCreate({ env: e, now: T0, rows: [row("old"), row("l", { kind: "link" })] });
    const refused = await hub(e).authExchange({
      env: e,
      now: T0 + 1,
      link: "l",
      bases: [JSON.stringify({ kind: "env-key", keyHash: "rotated" })],
      session: { hash: "new", expiresAt: T0 + 9_000 },
      end: "old",
    });
    expect(refused).toBeUndefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 2, hash: "old" })).toBeDefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 2, hash: "new" })).toBeUndefined();
    expect(
      await hub(e).authExchange({ env: e, now: T0 + 3, link: "l", bases: [BASIS], session: { hash: "x", expiresAt: T0 + 9 } })
    ).toBeUndefined();
  });

  it("returns no hash from any call", async () => {
    const e = newEnv();
    await hub(e).authCreate({ env: e, now: T0, rows: [row("a", { expiresAt: T0 + 10 * AUTH_TOUCH_MS }), row("l", { kind: "link", sessionUntil: T0 + 5 })] });
    const lookedUp = await hub(e).authLookup({ env: e, now: T0 + 1, hash: "a" });
    const touched = await hub(e).authLookup({ env: e, now: T0 + 2 * AUTH_TOUCH_MS, hash: "a" });
    const made = await hub(e).authExchange({ env: e, now: T0 + 1, link: "l", bases: [BASIS], session: { hash: "b", expiresAt: T0 + 9 } });
    for (const record of [lookedUp, touched, made, ...(await hub(e).authList({ env: e, now: T0 + 1 }))]) {
      expect(record).toBeDefined();
      expect(Object.keys(record!)).not.toContain("hash");
      expect(Object.keys(record!)).not.toContain("sessionUntil");
    }
  });

  it("revokes by hash, by public id, by group (links too), and by id only for its own principal", async () => {
    const e = newEnv();
    const other = JSON.stringify({ id: "key:k_1", role: "admin" });
    const { ids } = await hub(e).authCreate({
      env: e,
      now: T0,
      rows: [row("a"), row("b"), row("c", { principal: other, group: "other" }), row("d"), row("l", { kind: "link" })],
    });
    expect(await hub(e).authRevoke({ env: e, hash: "a" })).toEqual({ hashes: ["a"] });
    expect(await hub(e).authRevoke({ env: e, id: ids[2]!, principal: "env-key" })).toEqual({ hashes: [] });
    expect(await hub(e).authRevoke({ env: e, id: ids[2]!, principal: "key:k_1" })).toEqual({ hashes: ["c"] });
    expect((await hub(e).authRevoke({ env: e, group: "env-key" })).hashes.sort()).toEqual(["b", "d", "l"]);
    expect(
      await hub(e).authExchange({ env: e, now: T0, link: "l", bases: [BASIS], session: { hash: "z", expiresAt: T0 + 9 } })
    ).toBeUndefined();
    expect(await hub(e).authList({ env: e, now: T0 })).toEqual([]);
  });

  it("lists live sessions without hashes or links, optionally one principal's", async () => {
    const e = newEnv();
    const other = JSON.stringify({ id: "key:k_2", role: "admin" });
    await hub(e).authCreate({
      env: e,
      now: T0,
      rows: [row("a"), row("b", { principal: other }), row("l", { kind: "link" }), row("x", { expiresAt: T0 })],
    });
    const all = await hub(e).authList({ env: e, now: T0 + 1 });
    expect(all).toHaveLength(2);
    expect(JSON.stringify(all)).not.toContain('"hash"');
    expect(await hub(e).authList({ env: e, now: T0 + 1, principal: "key:k_2" })).toHaveLength(1);
  });
});

interface RunStub {
  start(opts: { env: string; runId: RunId; taskId: string; payload: string }): Promise<RunSnapshot>;
  completeWaitpoint(tokenId: string, resultJson: string): Promise<boolean>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/** Open a live tail on `stub`, recording its frames and its close code. */
async function tail(stub: { fetch(input: string, init?: RequestInit): Promise<Response> }, until?: number) {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (until !== undefined) headers[HEADERS.until] = String(until);
  const res = await stub.fetch("https://runmill/stream", { headers });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const frames: Array<{ type: string }> = [];
  let closed: number | undefined;
  ws.addEventListener("message", (evt) => {
    frames.push(JSON.parse(String((evt as MessageEvent).data)));
  });
  ws.addEventListener("close", (evt) => {
    closed = (evt as CloseEvent).code;
  });
  return {
    ws,
    frames,
    closed: () => closed,
    async waitFor(pred: () => boolean, ms = 5_000) {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`timeout; frames ${JSON.stringify(frames)}, closed ${closed}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

const cfRow = (hash: string, over: Partial<AuthRowInput> = {}): AuthRowInput =>
  row(hash, {
    principal: JSON.stringify({ id: "cloudflare", name: "me@box", role: "admin", login: "cloudflare" }),
    group: CLOUDFLARE_SESSION_GROUP,
    basis: JSON.stringify({ kind: "cloudflare" }),
    ...over,
  });

const adminKey = (hash: string, name = "mine"): AuthKeyInput => ({
  hash,
  name,
  role: "admin",
  createdBy: JSON.stringify({ id: "cloudflare", name: "me@box" }),
});

describe("the Cloudflare-login bootstrap", () => {
  it("is open until closed, and a Cloudflare login spends its verifier once", async () => {
    const e = newEnv();
    expect(await hub(e).authBootstrap({ env: e })).toEqual({ closed: false });
    const login = (verifier: string, rows: AuthRowInput[]) =>
      hub(e).authCloudflareLogin({ env: e, now: T0, verifier, spentUntil: T0 + 600_000, rows });
    const first = await login("v1", [cfRow("l1", { kind: "link" }), cfRow("c1", { kind: "cli" })]);
    expect("ids" in first && first.ids).toHaveLength(2);
    // A retry of the same call answers with what it made.
    expect(await login("v1", [cfRow("l1", { kind: "link" }), cfRow("c1", { kind: "cli" })])).toEqual(first);
    // The same verifier with new rows (a replay) is refused, and writes nothing.
    expect(await login("v1", [cfRow("c2", { kind: "cli" })])).toEqual({ refused: "spent" });
    expect(await hub(e).authLookup({ env: e, now: T0, hash: "c2" })).toBeUndefined();
    expect((await hub(e).authLookup({ env: e, now: T0, hash: "c1" }))?.group).toBe(CLOUDFLARE_SESSION_GROUP);
  });

  it("closes by hand once, deleting every Cloudflare session and link and nothing else, and stays closed", async () => {
    const e = newEnv();
    await hub(e).authCloudflareLogin({
      env: e,
      now: T0,
      verifier: "v",
      spentUntil: T0 + 600_000,
      rows: [cfRow("cb"), cfRow("cl", { kind: "link" })],
    });
    await hub(e).authCreate({ env: e, now: T0, rows: [row("envkey")] });
    const closed = await hub(e).authCloseBootstrap({ env: e, now: T0 + 1, by: "{\"id\":\"cloudflare\"}" });
    expect(closed.closed).toBe(true);
    expect(closed.hashes.sort()).toEqual(["cb", "cl"]);
    expect(await hub(e).authLookup({ env: e, now: T0 + 2, hash: "cb" })).toBeUndefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 2, hash: "envkey" })).toBeDefined();
    expect(await hub(e).authBootstrap({ env: e })).toEqual({
      closed: true,
      closedAt: T0 + 1,
      closedBy: "{\"id\":\"cloudflare\"}",
      reason: "closed",
    });
    // Closing again changes nothing, and a Cloudflare login is refused.
    expect(await hub(e).authCloseBootstrap({ env: e, now: T0 + 3, by: "x" })).toEqual({ closed: false, hashes: [] });
    expect((await hub(e).authBootstrap({ env: e })) as { closedAt: number }).toMatchObject({ closedAt: T0 + 1 });
    expect(
      await hub(e).authCloudflareLogin({ env: e, now: T0, verifier: "v2", spentUntil: T0 + 600_000, rows: [cfRow("c9")] })
    ).toEqual({ refused: "closed" });
  });

  it("closes at the first admin key, in the same write that creates it", async () => {
    const e = newEnv();
    await hub(e).authCloudflareLogin({ env: e, now: T0, verifier: "v", spentUntil: T0 + 600_000, rows: [cfRow("cb")] });
    const first = await hub(e).authKeyCreate({ env: e, now: T0 + 5, key: adminKey("k1") });
    expect(first.key).toMatchObject({ id: expect.stringMatching(/^k_[0-9a-f]{20}$/), name: "mine", role: "admin", createdAt: T0 + 5 });
    expect(first.key).not.toHaveProperty("hash");
    expect(first).toMatchObject({ closed: true, hashes: ["cb"] });
    expect(await hub(e).authBootstrap({ env: e })).toMatchObject({ closed: true, reason: "admin-key" });
    // A retry returns the same key; a second key closes nothing new.
    expect(await hub(e).authKeyCreate({ env: e, now: T0 + 6, key: adminKey("k1") })).toEqual({
      key: first.key,
      closed: false,
      hashes: [],
    });
    expect((await hub(e).authKeyCreate({ env: e, now: T0 + 7, key: adminKey("k2", "mine") })).closed).toBe(false);
  });
});

describe("closing the bootstrap at an Access or jwt login", () => {
  const accessRow = (hash: string, over: Partial<AuthRowInput> = {}): AuthRowInput =>
    row(hash, {
      principal: JSON.stringify({ id: "access:sub-1", name: "owner@example.com", role: "admin", login: "access", email: "owner@example.com" }),
      group: "access:sub-1",
      basis: JSON.stringify({ kind: "access" }),
      ...over,
    });
  const BY = JSON.stringify({ id: "access:sub-1", name: "owner@example.com" });

  it("closes in the same write that creates the session, ending every Cloudflare session, and a retry changes nothing", async () => {
    const e = newEnv();
    await hub(e).authCloudflareLogin({ env: e, now: T0, verifier: "v", spentUntil: T0 + 600_000, rows: [cfRow("cb"), cfRow("cl", { kind: "link" })] });
    const created = await hub(e).authCreate({ env: e, now: T0 + 5, rows: [accessRow("a1")], close: { by: BY, reason: "access" } });
    expect(created.ids).toHaveLength(1);
    expect(created.hashes?.sort()).toEqual(["cb", "cl"]);
    expect(await hub(e).authBootstrap({ env: e })).toEqual({ closed: true, closedAt: T0 + 5, closedBy: BY, reason: "access" });
    expect(await hub(e).authLookup({ env: e, now: T0 + 6, hash: "cb" })).toBeUndefined();
    expect((await hub(e).authLookup({ env: e, now: T0 + 6, hash: "a1" }))?.group).toBe("access:sub-1");
    // A retry of the same call answers with the same row, and closes nothing again.
    const retry = await hub(e).authCreate({ env: e, now: T0 + 7, rows: [accessRow("a1")], close: { by: "someone else", reason: "access" } });
    expect(retry).toEqual({ ids: created.ids });
    expect(await hub(e).authBootstrap({ env: e })).toMatchObject({ closedAt: T0 + 5, closedBy: BY });
    // A later admin's login finds it closed and closes nothing.
    const later = await hub(e).authCreate({ env: e, now: T0 + 8, rows: [accessRow("a2")], close: { by: "x", reason: "jwt" } });
    expect(later.hashes).toEqual([]);
    expect(await hub(e).authBootstrap({ env: e })).toMatchObject({ reason: "access" });
  });

  it("writes no closure when the create is refused, since both are one write", async () => {
    const e = newEnv();
    await hub(e).authCloudflareLogin({ env: e, now: T0, verifier: "v", spentUntil: T0 + 600_000, rows: [cfRow("cb")] });
    // A parent CLI session that doesn't exist: the create is refused.
    const refused = await hub(e).authCreate({
      env: e,
      now: T0 + 1,
      rows: [accessRow("a1", { kind: "link" })],
      parent: "no-such-cli-session",
      close: { by: BY, reason: "access" },
    });
    expect(refused).toEqual({ refused: "ended" });
    expect(await hub(e).authBootstrap({ env: e })).toEqual({ closed: false });
    expect(await hub(e).authLookup({ env: e, now: T0 + 2, hash: "cb" })).toBeDefined();
  });

  it("records jwt as the reason through a hand close too", async () => {
    const e = newEnv();
    const stub = hub(e) as unknown as { authCloseBootstrap(a: { env: string; now: number; by: string; reason: string }): Promise<{ closed: boolean }> };
    expect((await stub.authCloseBootstrap({ env: e, now: T0, by: "{}", reason: "jwt" })).closed).toBe(true);
    expect(await hub(e).authBootstrap({ env: e })).toMatchObject({ reason: "jwt" });
    // An unknown reason is recorded as a hand close.
    const f = newEnv();
    await (hub(f) as unknown as typeof stub).authCloseBootstrap({ env: f, now: T0, by: "{}", reason: "made-up" });
    expect(await hub(f).authBootstrap({ env: f })).toMatchObject({ reason: "closed" });
  });
});

describe("admin keys", () => {
  it("are found by hash, listed newest first without hashes, and revoked with their sessions", async () => {
    const e = newEnv();
    const a = (await hub(e).authKeyCreate({ env: e, now: T0, key: adminKey("ka", "ci") })).key;
    const b = (await hub(e).authKeyCreate({ env: e, now: T0 + 1, key: adminKey("kb", "laptop") })).key;
    expect(await hub(e).authKeyLookup({ env: e, hash: "ka", now: T0 + 2 })).toEqual({ ...a, lastUsedAt: T0 + 2 });
    expect(await hub(e).authKeyLookup({ env: e, hash: "nothing" })).toBeUndefined();
    expect((await hub(e).authKeyList({ env: e })).map((k) => k.name)).toEqual(["laptop", "ci"]);

    await hub(e).authCreate({
      env: e,
      now: T0,
      rows: [row("sa", { group: keySessionGroup(a.id) }), row("sb", { group: keySessionGroup(b.id) })],
    });
    const revoked = await hub(e).authKeyRevoke({ env: e, now: T0 + 2, id: a.id, by: "x" });
    expect(revoked).toEqual({ revoked: true, hash: "ka", hashes: ["sa"] });
    expect(await hub(e).authKeyLookup({ env: e, hash: "ka" })).toBeUndefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 3, hash: "sa" })).toBeUndefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 3, hash: "sb" })).toBeDefined();
    expect((await hub(e).authKeyList({ env: e })).map((k) => k.id)).toEqual([b.id]);
    // Revoking again (a retry of a call that committed) answers as the first
    // did, so the caller still forgets the key; an unknown id changes nothing.
    expect(await hub(e).authKeyRevoke({ env: e, now: T0 + 4, id: a.id, by: "x" })).toEqual({
      revoked: true,
      hash: "ka",
      hashes: [],
    });
    expect(await hub(e).authKeyRevoke({ env: e, now: T0 + 4, id: "k_nope", by: "x" })).toEqual({ revoked: false, hashes: [] });
  });

  it("creates no session for a key revoked or a bootstrap closed before the write, nor under an ended parent", async () => {
    const e = newEnv();
    const k = (await hub(e).authKeyCreate({ env: e, now: T0, key: adminKey("kk") })).key;
    const keyRow = (hash: string, over: Partial<AuthRowInput> = {}) =>
      row(hash, { group: keySessionGroup(k.id), basis: JSON.stringify({ kind: "key" }), ...over });
    const cli = await hub(e).authCreate({ env: e, now: T0, rows: [keyRow("parent", { kind: "cli", expiresAt: T0 + 600_000 })] });
    expect("ids" in cli).toBe(true);
    // A login the parent CLI session authorizes works while it lives.
    expect("ids" in (await hub(e).authCreate({ env: e, now: T0, rows: [keyRow("child1")], parent: "parent" }))).toBe(true);
    await hub(e).authKeyRevoke({ env: e, now: T0 + 1, id: k.id, by: "x" });
    // The handler may still hold the key or its session in its cache.
    expect(await hub(e).authCreate({ env: e, now: T0 + 2, rows: [keyRow("late")] })).toEqual({ refused: "revoked" });
    // The group is checked first: its key is revoked, though the parent ended with it too.
    expect(await hub(e).authCreate({ env: e, now: T0 + 2, rows: [keyRow("late2")], parent: "parent" })).toEqual({
      refused: "revoked",
    });
    expect(await hub(e).authCreate({ env: e, now: T0 + 2, rows: [row("x", { group: keySessionGroup("k_nope") })] })).toEqual({
      refused: "revoked",
    });
    expect(await hub(e).authLookup({ env: e, now: T0 + 2, hash: "late" })).toBeUndefined();

    // The same for a Cloudflare login once the bootstrap is closed.
    const c = newEnv();
    await hub(c).authCloseBootstrap({ env: c, now: T0, by: "x" });
    expect(await hub(c).authCreate({ env: c, now: T0, rows: [cfRow("cfl")] })).toEqual({ refused: "closed" });
    // An expired parent is ended too; an env-key login is the handler's to recheck.
    const p = newEnv();
    await hub(p).authCreate({ env: p, now: T0, rows: [row("old", { kind: "cli", expiresAt: T0 + 10 })] });
    expect(await hub(p).authCreate({ env: p, now: T0 + 10, rows: [row("n")], parent: "old" })).toEqual({ refused: "ended" });
    expect("ids" in (await hub(p).authCreate({ env: p, now: T0, rows: [row("n2")] }))).toBe(true);
  });

  it("drops, at lookup and exchange, a row whose key was revoked or whose bootstrap closed", async () => {
    const e = newEnv();
    const k = (await hub(e).authKeyCreate({ env: e, now: T0, key: adminKey("kk") })).key;
    // Rows that predate the revoke and closure, as one written by an older
    // engine, or by a write that raced them, would be.
    await runInDurableObject(env.RUNMILL.get(env.RUNMILL.idFromName(authDOName(e))), async (_i, state) => {
      const insert = (hash: string, kind: string, group: string) =>
        state.storage.sql.exec(
          `INSERT INTO auth_session (hash, id, kind, principal, grp, basis, created_at, last_seen_at, expires_at)
           VALUES (?, ?, ?, '{}', ?, '{}', ?, ?, ?)`,
          hash,
          `s_${hash}`,
          kind,
          group,
          T0,
          T0,
          T0 + 600_000
        );
      insert("ks", "browser", keySessionGroup(k.id));
      insert("kl", "link", keySessionGroup(k.id));
      insert("cs", "browser", CLOUDFLARE_SESSION_GROUP);
      // Creating the key closed the bootstrap already.
      state.storage.sql.exec(`UPDATE auth_key SET revoked_at = ? WHERE id = ?`, T0, k.id);
    });
    expect(await hub(e).authLookup({ env: e, now: T0 + 1, hash: "ks" })).toBeUndefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 1, hash: "cs" })).toBeUndefined();
    expect(
      await hub(e).authExchange({ env: e, now: T0 + 1, link: "kl", bases: ["{}"], session: { hash: "nb", expiresAt: T0 + 60_000 } })
    ).toBeUndefined();
    expect(await hub(e).authList({ env: e, now: T0 + 1 })).toEqual([]);
  });

  it("creates no key for a caller whose key was revoked, whose session ended, or whose bootstrap closed", async () => {
    const e = newEnv();
    const k = (await hub(e).authKeyCreate({ env: e, now: T0, key: adminKey("k0") })).key;
    await hub(e).authCreate({ env: e, now: T0, rows: [row("sess", { kind: "cli", expiresAt: T0 + 600_000 })] });
    // Live callers create keys.
    const byKey = await hub(e).authKeyCreate({ env: e, now: T0, key: adminKey("k1"), caller: { group: keySessionGroup(k.id) } });
    expect(byKey.refused).toBeUndefined();
    expect((await hub(e).authKeyCreate({ env: e, now: T0, key: adminKey("k2"), caller: { session: "sess" } })).refused).toBeUndefined();
    await hub(e).authKeyRevoke({ env: e, now: T0 + 1, id: k.id, by: "x" });
    await hub(e).authRevoke({ env: e, hash: "sess" });
    expect(await hub(e).authKeyCreate({ env: e, now: T0 + 2, key: adminKey("k3"), caller: { group: keySessionGroup(k.id) } })).toEqual({
      refused: "revoked",
    });
    expect(await hub(e).authKeyCreate({ env: e, now: T0 + 2, key: adminKey("k4"), caller: { session: "sess" } })).toEqual({
      refused: "ended",
    });
    expect(await hub(e).authKeyLookup({ env: e, hash: "k3" })).toBeUndefined();
    expect(await hub(e).authKeyLookup({ env: e, hash: "k4" })).toBeUndefined();

    // A live Cloudflare session creates the first key, which closes the
    // bootstrap; once it is closed, a stale Cloudflare caller creates none.
    const c = newEnv();
    await hub(c).authCloudflareLogin({ env: c, now: T0, verifier: "v", spentUntil: T0 + 600_000, rows: [cfRow("cfc", { kind: "cli" })] });
    const first = await hub(c).authKeyCreate({
      env: c,
      now: T0,
      key: adminKey("c1"),
      caller: { group: CLOUDFLARE_SESSION_GROUP, session: "cfc" },
    });
    expect(first).toMatchObject({ closed: true, hashes: ["cfc"] });
    expect(
      await hub(c).authKeyCreate({ env: c, now: T0, key: adminKey("c2"), caller: { group: CLOUDFLARE_SESSION_GROUP, session: "cfc" } })
    ).toEqual({ refused: "closed" });
  });

  it("voids a sign-in link when the CLI session that minted it is revoked on its own", async () => {
    const e = newEnv();
    await hub(e).authCreate({ env: e, now: T0, rows: [row("cli", { kind: "cli", expiresAt: T0 + 600_000 })] });
    await hub(e).authCreate({ env: e, now: T0, rows: [row("l1", { kind: "link" }), row("l2", { kind: "link" })], parent: "cli" });
    const session = (hash: string) => ({ hash, expiresAt: T0 + 60_000 });
    // While the CLI session lives, its link signs in.
    expect(await hub(e).authExchange({ env: e, now: T0 + 1, link: "l1", bases: [BASIS], session: session("b1") })).toBeDefined();
    await hub(e).authRevoke({ env: e, hash: "cli" });
    expect(await hub(e).authExchange({ env: e, now: T0 + 2, link: "l2", bases: [BASIS], session: session("b2") })).toBeUndefined();
    expect(await hub(e).authLookup({ env: e, now: T0 + 2, hash: "b2" })).toBeUndefined();
  });

  it("answers reads on a hub that has none without creating it", async () => {
    const e = newEnv();
    expect(await hub(e).authKeyList({ env: e })).toEqual([]);
    expect(await hub(e).authKeyLookup({ env: e, hash: "x" })).toBeUndefined();
    expect(await hub(e).authBootstrap({ env: e })).toEqual({ closed: false });
  });
});

describe("a live tail's deadline", () => {
  it("closes a run socket with 4001 at its first frame past the deadline, sending it nothing", async () => {
    const e = newEnv();
    const runId = `run_dl-${crypto.randomUUID().slice(0, 8)}` as RunId;
    const stub = env.RUNMILL.get(env.RUNMILL.idFromName(runDOName(e, runId))) as unknown as RunStub;
    await stub.start({ env: e, runId, taskId: "approval", payload: superjson.stringify(null) });
    const bounded = await tail(stub, Date.now() + 300);
    const open = await tail(stub);
    await bounded.waitFor(() => bounded.frames.length === 1);
    expect(bounded.frames[0]!.type).toBe("snapshot");
    await new Promise((r) => setTimeout(r, 400));
    await stub.completeWaitpoint("tok-1", superjson.stringify({ ok: true }));
    await bounded.waitFor(() => bounded.closed() !== undefined);
    expect(bounded.closed()).toBe(SOCKET_REAUTH_CODE);
    expect(bounded.frames).toHaveLength(1);
    // A socket without a deadline (a token's) is sent the frame.
    await open.waitFor(() => open.frames.some((f) => f.type === "status"));
    expect(open.closed()).toBeUndefined();
    open.ws.close();
  });

  it("closes a tag socket past its deadline when the client sends anything", async () => {
    const e = newEnv();
    const tag = `t-${crypto.randomUUID().slice(0, 8)}`;
    const stub = env.RUNMILL.get(env.RUNMILL.idFromName(tagDOName(e, tag))) as unknown as RunStub;
    const original = stub.fetch.bind(stub);
    const tagged = { fetch: (input: string, init?: RequestInit) => original(`${input}?env=${e}&tag=${tag}`, init) };
    const bounded = await tail(tagged, Date.now() + 200);
    await bounded.waitFor(() => bounded.frames.length === 1);
    await new Promise((r) => setTimeout(r, 300));
    bounded.ws.send("ping");
    await bounded.waitFor(() => bounded.closed() !== undefined);
    expect(bounded.closed()).toBe(SOCKET_REAUTH_CODE);
  });
});
