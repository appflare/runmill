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
    expect(logs.some((l) => l.includes("api down") && l.includes("sweep"))).toBe(true);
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
