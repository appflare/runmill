/**
 * Settings → Team's requests (`dashboard/src/lib/access-team.ts`): when the
 * section stays hidden, what it says when the table can't be read, what it
 * sends, and how the form's rows become roles. The routes themselves are
 * tested in access-shared.test.ts.
 */
import { describe, expect, it } from "vitest";
import { describeRoles, readTeam, removeTeamEntry, rolesToRows, rowsToRoles, setTeamEntry } from "../../dashboard/src/lib/access-team";

const answering = (status: number, body: unknown = {}) => {
  const sent: { path: string; init?: RequestInit }[] = [];
  const request = async (path: string, init?: RequestInit) => {
    sent.push({ path, ...(init === undefined ? {} : { init }) });
    return Response.json(body, { status });
  };
  return { request, sent };
};

describe("Settings → Team", () => {
  it("hides itself for anyone but a super-admin, and on an instance with no table", async () => {
    for (const status of [401, 403, 404]) expect(await readTeam(answering(status).request), String(status)).toEqual({ hidden: true });
    expect(await readTeam(answering(503, { error: "down" }).request)).toEqual({
      error: "Couldn't read the account's role table. Try again in a moment.",
    });
    const table = { instance: "samarkand", entries: [], truncated: false, log: [], you: "lead@example.com" };
    expect(await readTeam(answering(200, table).request)).toEqual({ table });
  });

  it("puts and deletes an entry by its encoded name, and shows the server's reason for a refusal", async () => {
    const ok = answering(200);
    expect(await setTeamEntry(ok.request, " *@example.com ", { samarkand: "viewer" })).toEqual({ ok: true });
    expect(ok.sent[0]).toMatchObject({ path: "/api/access/team/*%40example.com", init: { method: "PUT", body: JSON.stringify({ roles: { samarkand: "viewer" } }) } });
    expect(await removeTeamEntry(ok.request, "dev2@example.com")).toEqual({ ok: true });
    expect(ok.sent[1]).toMatchObject({ path: "/api/access/team/dev2%40example.com", init: { method: "DELETE" } });
    const refused = answering(409, { error: "you can't take away your own *:admin" });
    expect(await setTeamEntry(refused.request, "lead@example.com", { "*": "operator" })).toEqual({
      ok: false,
      error: "you can't take away your own *:admin",
    });
  });

  it("turns the form's rows into roles, refusing a blank or repeated instance", () => {
    expect(rowsToRoles([{ instance: " Samarkand ", role: "admin" }, { instance: "*", role: "viewer" }])).toEqual({
      roles: { samarkand: "admin", "*": "viewer" },
    });
    expect(rowsToRoles([{ instance: "", role: "admin" }])).toHaveProperty("error");
    expect(rowsToRoles([{ instance: "a", role: "admin" }, { instance: "A", role: "viewer" }])).toHaveProperty("error");
    expect(rowsToRoles([])).toHaveProperty("error");
    expect(rolesToRows({ billing: "viewer", "*": "admin", alpha: "operator" }).map((r) => r.instance)).toEqual(["*", "alpha", "billing"]);
    expect(describeRoles({ samarkand: "viewer", "*": "admin" })).toBe("*: admin, samarkand: viewer");
    expect(describeRoles(null)).toBe("removed");
  });
});
