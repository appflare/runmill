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
import { env } from "cloudflare:test";
import superjson from "superjson";
import { describe, expect, it } from "vitest";
import {
  AUTH_TOUCH_MS,
  authDOName,
  HEADERS,
  runDOName,
  SOCKET_REAUTH_CODE,
  tagDOName,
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
  authCreate(args: { env: string; now: number; rows: AuthRowInput[]; end?: string }): Promise<{ ids: string[] }>;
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
      rows: [row("a"), row("b"), row("c", { principal: other, group: "key:k_1" }), row("d"), row("l", { kind: "link" })],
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
