import { describe, expect, test } from "bun:test";
import { CloudflareApi, credsFromEnv, deployWorker, maskText, putSecret, TIMED_OUT, wranglerRunner, type Wrangler } from "./cloudflare";
import { maskOrigin } from "../lib/harness";

describe("masking", () => {
  test("hides the workers.dev subdomain anywhere in wrangler output", () => {
    const out = "Deployed runmill-ab-abcd1234-base triggers\n  https://runmill-ab-abcd1234-base.acme-prod.workers.dev\nCurrent Version ID: x";
    const masked = maskText(out);
    expect(masked).not.toContain("acme-prod");
    expect(masked).toContain("https://runmill-ab-abcd1234-base.<subdomain>.workers.dev");
  });

  test("agrees with maskOrigin on an origin", () => {
    const o = "https://runmill-ab-abcd1234-cand.acme-prod.workers.dev";
    expect(maskText(o)).toBe(maskOrigin(o));
  });
});

describe("credentials", () => {
  test("refuses to start without both values", () => {
    expect(() => credsFromEnv({})).toThrow(/CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN/);
    expect(() => credsFromEnv({ CLOUDFLARE_ACCOUNT_ID: "a" })).toThrow();
    expect(credsFromEnv({ CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_API_TOKEN: "t" })).toEqual({ accountId: "a", apiToken: "t" });
  });
});

describe("wrangler wrappers", () => {
  const recorder = (): { w: Wrangler; calls: Array<{ args: string[]; input?: string }> } => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    return {
      calls,
      w: async (args, opts) => {
        calls.push({ args, ...(opts?.input === undefined ? {} : { input: opts.input }) });
        return { code: 0, out: "" };
      },
    };
  };

  test("deploy and secret refuse names outside the prefix", async () => {
    const { w, calls } = recorder();
    await expect(deployWorker(w, "/c.json", "runmill-bench")).rejects.toThrow();
    await expect(putSecret(w, "/c.json", "my-api", "K", "v")).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  test("the secret goes over stdin, never in the arguments", async () => {
    const { w, calls } = recorder();
    await putSecret(w, "/c.json", "runmill-ab-abcd1234-base", "RUNMILL_API_KEY", "s3cret");
    expect(calls[0]!.args.join(" ")).not.toContain("s3cret");
    expect(calls[0]!.input).toBe("s3cret");
  });
});

describe("REST client", () => {
  const api = (routes: Record<string, unknown>): CloudflareApi =>
    new CloudflareApi({ accountId: "acct", apiToken: "tok" }, async (url) => {
      const path = new URL(url).pathname + new URL(url).search;
      const hit = Object.entries(routes).find(([k]) => path.includes(k));
      return hit ? Response.json(hit[1]) : Response.json({ success: false, errors: [{ message: "no route" }] }, { status: 404 });
    });

  test("namespacesOf matches the script name exactly and only for tool names", async () => {
    const a = api({
      "/durable_objects/namespaces": {
        success: true,
        result: [
          { id: "1", script: "runmill-ab-abcd1234-base" },
          { id: "2", script: "runmill-ab-abcd1234-base-old" },
          { id: "3", script: "runmill-bench" },
        ],
        result_info: { page: 1, total_pages: 1 },
      },
    });
    expect(await a.namespacesOf("runmill-ab-abcd1234-base")).toEqual(["1"]);
    await expect(a.namespacesOf("runmill-bench")).rejects.toThrow();
  });

  test("API errors are reported with the subdomain masked", async () => {
    const a = new CloudflareApi({ accountId: "acct", apiToken: "tok" }, async () =>
      Response.json({ success: false, errors: [{ message: "x.acme-prod.workers.dev is broken" }] }, { status: 400 })
    );
    await expect(a.subdomain()).rejects.toThrow("x.<subdomain>.workers.dev is broken");
  });
});

describe("wrangler runner", () => {
  test("a call past its timeout is killed, reported as failed, and leaves the session's children", async () => {
    const children = new Set<import("bun").Subprocess>();
    const lines: string[] = [];
    const w = wranglerRunner({ bin: "/bin/sh", cwd: "/tmp", creds: undefined, log: (l) => lines.push(l), children, timeoutMs: 200 });
    const pending = w(["-c", "sleep 30"]);
    await Bun.sleep(50);
    expect(children.size).toBe(1);
    const r = await pending;
    expect(r.code).toBe(TIMED_OUT);
    expect(r.out).toMatch(/timed out after 0 s and was killed/);
    expect(children.size).toBe(0);
  });

  test("a call killed by the session (a signal) returns rather than hanging", async () => {
    const children = new Set<import("bun").Subprocess>();
    const w = wranglerRunner({ bin: "/bin/sh", cwd: "/tmp", creds: undefined, log: () => {}, children });
    const pending = w(["-c", "sleep 30 & wait"]);
    await Bun.sleep(50);
    for (const c of children) c.kill("SIGKILL");
    const r = await pending;
    expect(r.code).not.toBe(0);
    expect(children.size).toBe(0);
  });

  test("never passes the token to a dry run", async () => {
    const w = wranglerRunner({ bin: "/bin/sh", cwd: "/tmp", creds: undefined, log: () => {} });
    const prev = process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_API_TOKEN = "should-not-leak";
    try {
      const r = await w(["-c", 'echo "token=[$CLOUDFLARE_API_TOKEN]"']);
      expect(r.out).toContain("token=[]");
    } finally {
      if (prev === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
      else process.env.CLOUDFLARE_API_TOKEN = prev;
    }
  });
});

describe("account id masking", () => {
  test("API errors and the request path never show the account id or token", async () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    const a = new CloudflareApi({ accountId, apiToken: "tok-secret-value" }, async () =>
      Response.json({ success: false, errors: [{ message: `account ${accountId} lacks permission (token tok-secret-value)` }] }, { status: 403 })
    );
    const err = await a.listScripts().catch((e: Error) => e);
    expect(String(err)).not.toContain(accountId);
    expect(String(err)).not.toContain("tok-secret-value");
    expect(String(err)).toContain("/accounts/<account>/workers/scripts");
    // And in anything logged afterwards.
    expect(maskText(`deploying to ${accountId}`)).toBe("deploying to <account>");
  });

  test("credentials from the environment are masked as soon as they are read", () => {
    credsFromEnv({ CLOUDFLARE_ACCOUNT_ID: "fedcba9876543210", CLOUDFLARE_API_TOKEN: "another-token" });
    expect(maskText("x fedcba9876543210 another-token y")).toBe("x <account> <token> y");
  });
});
