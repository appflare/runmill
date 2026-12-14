import { describe, expect, test } from "bun:test";
import { Session } from "./session";

describe("teardown", () => {
  test("runs every action once, newest first, past a failing one", async () => {
    const ran: string[] = [];
    const logs: string[] = [];
    const s = new Session((m) => logs.push(m));
    s.onTeardown("remove checkout", () => void ran.push("checkout"));
    s.onTeardown("delete base", () => {
      ran.push("base");
      throw new Error("api down");
    });
    s.onTeardown("delete cand", async () => void ran.push("cand"));
    await Promise.all([s.teardown(), s.teardown()]);
    await s.teardown();
    expect(ran).toEqual(["cand", "base", "checkout"]);
    expect(logs.some((l) => l.includes("api down"))).toBe(true);
    expect(logs.some((l) => l.includes("ab.ts sweep"))).toBe(true);
  });

  test("finalizes once, with the reason it ended early", () => {
    const reasons: Array<string | undefined> = [];
    const s = new Session(() => {});
    s.finalizer = (r) => void reasons.push(r);
    s.finalize("SIGINT");
    s.finalize(undefined);
    expect(reasons).toEqual(["SIGINT"]);
  });

  test("the wall ceiling stops driving and kills driver subprocesses", async () => {
    const s = new Session(() => {});
    const child = Bun.spawn(["sleep", "30"]);
    s.children.add(child);
    s.armDeadline(10);
    await Bun.sleep(50);
    expect(s.stopped).toBe("wall-time ceiling reached");
    expect(await child.exited).not.toBe(0);
    await s.teardown();
  });
});

describe("teardown problems and children", () => {
  test("a leftover or a failing step is collected, with a loud sweep banner", async () => {
    const logs: string[] = [];
    const s = new Session((m) => logs.push(m));
    s.onTeardown("delete base", () => s.leftover("delete of runmill-ab-abcd1234-base incomplete: namespace ns-1 still in the account"));
    s.onTeardown("delete cand", () => {
      throw new Error("api down");
    });
    await s.teardown();
    expect(s.problems).toHaveLength(2);
    expect(logs.some((l) => l.startsWith("TEARDOWN INCOMPLETE: 2 problem(s)"))).toBe(true);
    expect(logs.some((l) => l.includes("ab.ts sweep"))).toBe(true);
  });

  test("a clean teardown has no problems and no banner", async () => {
    const logs: string[] = [];
    const s = new Session((m) => logs.push(m));
    s.onTeardown("delete", () => {});
    await s.teardown();
    expect(s.problems).toEqual([]);
    expect(logs.some((l) => l.includes("TEARDOWN INCOMPLETE"))).toBe(false);
  });

  test("a signal during a deploy kills the deploy, waits for it to exit, then deletes", async () => {
    const order: string[] = [];
    const s = new Session(() => {});
    const deploy = Bun.spawn(["sleep", "30"]);
    s.children.add(deploy);
    void deploy.exited.then(() => order.push("deploy exited"));
    s.onTeardown("delete cand", () => void order.push("delete"));
    s.stop("SIGINT");
    await s.teardown();
    expect(order).toEqual(["deploy exited", "delete"]);
  });
});
