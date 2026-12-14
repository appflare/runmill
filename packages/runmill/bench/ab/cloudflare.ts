/**
 * Every call this tool makes to Cloudflare goes through this file: the REST
 * and GraphQL client, and the wrangler runner. Both refuse to act on a name
 * outside the tool's prefix, so a bug elsewhere cannot deploy over, or
 * delete, anything else in the account.
 *
 * Nothing here prints the API token, the account id, the account's
 * workers.dev subdomain, or the bench API key. Wrangler's own output names
 * the deployed URL, and API paths and errors carry the account id, so both
 * are masked before they are shown or logged.
 */
import type { Subprocess } from "bun";
import { isToolName } from "./plan";

export interface CfCreds {
  accountId: string;
  apiToken: string;
}

export function credsFromEnv(env: Record<string, string | undefined> = process.env): CfCreds {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = env.CLOUDFLARE_API_TOKEN?.trim();
  if (!accountId || !apiToken) {
    throw new Error(
      "set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN. The token needs Workers Scripts edit, " +
        "Workers subdomain read, and Account Analytics read."
    );
  }
  maskValue(accountId, "<account>");
  maskValue(apiToken, "<token>");
  return { accountId, apiToken };
}

const masked = new Map<string, string>();

/** From now on `maskText` replaces `value` with `label` wherever it appears. */
export function maskValue(value: string, label: string): void {
  if (value.length >= 6) masked.set(value, label);
}

/** Hides the account's workers.dev subdomain, and every value given to `maskValue`, anywhere in a block of text. */
export function maskText(text: string): string {
  let out = text.replace(/\b([a-z0-9-]+)\.([a-z0-9-]+)\.workers\.dev\b/gi, "$1.<subdomain>.workers.dev");
  for (const [value, label] of masked) out = out.split(value).join(label);
  return out;
}

export function assertToolName(name: string): void {
  if (!isToolName(name)) throw new Error(`refusing to act on ${JSON.stringify(name)}: not a runmill-ab resource`);
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface DoNamespace {
  id: string;
  name?: string;
  script?: string;
  class?: string;
}

const API = "https://api.cloudflare.com/client/v4";

export class CloudflareApi {
  constructor(
    readonly creds: CfCreds,
    private readonly fetchImpl: FetchLike = fetch
  ) {
    maskValue(creds.accountId, "<account>");
    maskValue(creds.apiToken, "<token>");
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<{ result: T; resultInfo?: { page?: number; total_pages?: number } }> {
    const res = await this.fetchImpl(`${API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.creds.apiToken}`, "content-type": "application/json", ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let body: { success?: boolean; result?: T; errors?: Array<{ message?: string }>; result_info?: { page?: number; total_pages?: number } };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(maskText(`Cloudflare API ${path.split("?")[0]}: ${res.status}, non-JSON response`));
    }
    if (!res.ok || body.success === false) {
      const msg = (body.errors ?? []).map((e) => e.message).join("; ") || `status ${res.status}`;
      throw new Error(maskText(`Cloudflare API ${path.split("?")[0]}: ${msg}`));
    }
    return { result: body.result as T, resultInfo: body.result_info };
  }

  private get acct(): string {
    return `/accounts/${encodeURIComponent(this.creds.accountId)}`;
  }

  /** The account's workers.dev subdomain. Callers must never print it. */
  async subdomain(): Promise<string> {
    const { result } = await this.request<{ subdomain: string }>(`${this.acct}/workers/subdomain`);
    if (!result?.subdomain) throw new Error("the account has no workers.dev subdomain");
    return result.subdomain;
  }

  /** Every Worker script name in the account. Read-only. */
  async listScripts(): Promise<string[]> {
    const { result } = await this.request<Array<{ id: string }>>(`${this.acct}/workers/scripts`);
    return (result ?? []).map((s) => s.id);
  }

  /** Every Durable Object namespace in the account. Read-only. */
  async listNamespaces(): Promise<DoNamespace[]> {
    const all: DoNamespace[] = [];
    for (let page = 1; page <= 50; page += 1) {
      const { result, resultInfo } = await this.request<DoNamespace[]>(
        `${this.acct}/workers/durable_objects/namespaces?per_page=1000&page=${page}`
      );
      all.push(...(result ?? []));
      if (resultInfo?.total_pages === undefined || page >= resultInfo.total_pages) break;
    }
    return all;
  }

  /** The namespace ids owned by one of this tool's Workers. */
  async namespacesOf(script: string): Promise<string[]> {
    assertToolName(script);
    return (await this.listNamespaces()).filter((n) => n.script === script).map((n) => n.id);
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.fetchImpl(`${API}/graphql`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.creds.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: Array<{ message?: string }> | null };
    if (!res.ok || (body.errors && body.errors.length > 0)) {
      throw new Error(maskText(`GraphQL analytics: ${(body.errors ?? []).map((e) => e.message).join("; ") || `status ${res.status}`}`));
    }
    if (body.data === undefined) throw new Error("GraphQL analytics: empty response");
    return body.data;
  }
}

export interface WranglerResult {
  code: number;
  /** stdout and stderr together, already masked. */
  out: string;
}

export type Wrangler = (args: string[], opts?: { input?: string; timeoutMs?: number }) => Promise<WranglerResult>;

/** A wrangler call that has not exited by then is killed and counted as failed. */
export const WRANGLER_TIMEOUT_MS = 5 * 60_000;
/** Exit code reported for a wrangler call killed at its timeout. */
export const TIMED_OUT = 124;

/**
 * Runs the checkout's own wrangler. Credentials pass through the environment
 * and nothing else; output is masked before anyone sees it.
 *
 * Every call has a timeout, and joins `children` while it runs, so the
 * session's signal handler and teardown kill a deploy in flight before they
 * delete what it may have created.
 */
export function wranglerRunner(opts: {
  bin: string;
  cwd: string;
  creds: CfCreds | undefined;
  log: (line: string) => void;
  children?: Set<Subprocess>;
  timeoutMs?: number;
}): Wrangler {
  return async (args, { input, timeoutMs } = {}) => {
    // Without credentials (a local --dry-run) the token is removed from the
    // child's environment outright, so a bundle check cannot reach the account.
    const env: Record<string, string | undefined> = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
    delete env.CLOUDFLARE_API_TOKEN;
    delete env.CLOUDFLARE_ACCOUNT_ID;
    if (opts.creds !== undefined) {
      env.CLOUDFLARE_ACCOUNT_ID = opts.creds.accountId;
      env.CLOUDFLARE_API_TOKEN = opts.creds.apiToken;
    }
    const proc = Bun.spawn([opts.bin, ...args], {
      cwd: opts.cwd,
      env,
      stdin: input === undefined ? "ignore" : new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    });
    opts.children?.add(proc);
    const limit = timeoutMs ?? opts.timeoutMs ?? WRANGLER_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
      setTimeout(() => proc.kill("SIGKILL"), 5_000).unref?.();
    }, limit);
    // Output is read as it comes rather than to the end of the pipe: a killed
    // wrangler can leave a helper process holding the pipe open.
    const stdout = drain(proc.stdout);
    const stderr = drain(proc.stderr);
    let code: number;
    try {
      code = await proc.exited;
    } finally {
      clearTimeout(timer);
      opts.children?.delete(proc);
    }
    await Promise.race([Promise.all([stdout.done, stderr.done]), new Promise((r) => setTimeout(r, 2_000))]);
    stdout.cancel();
    stderr.cancel();
    let text = `${stdout.text()}${stderr.text()}`;
    if (timedOut) {
      code = TIMED_OUT;
      text += `\nwrangler ${args[0] ?? ""} timed out after ${Math.round(limit / 1000)} s and was killed`;
    }
    const out = maskText(text);
    for (const line of out.split("\n")) if (line.trim().length > 0) opts.log(`  wrangler: ${line}`);
    return { code, out };
  };
}

function drain(stream: ReadableStream<Uint8Array>): { text: () => string; done: Promise<void>; cancel: () => void } {
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  const done = (async () => {
    for (;;) {
      const r = await reader.read();
      if (r.done) return;
      chunks.push(decoder.decode(r.value, { stream: true }));
    }
  })().catch(() => {});
  return { text: () => chunks.join(""), done, cancel: () => void reader.cancel().catch(() => {}) };
}

/** Local only: bundles the Worker to `outdir` and exits. Needs no credentials. */
export async function bundleWorker(w: Wrangler, configPath: string, outdir: string): Promise<void> {
  const r = await w(["deploy", "--dry-run", "--config", configPath, "--outdir", outdir]);
  if (r.code !== 0) throw new Error(`wrangler deploy --dry-run failed for ${configPath}`);
}

export async function deployWorker(w: Wrangler, configPath: string, name: string): Promise<void> {
  assertToolName(name);
  const r = await w(["deploy", "--config", configPath, "--name", name]);
  if (r.code !== 0) throw new Error(`wrangler deploy failed for ${name}`);
}

/** The value goes over stdin, never on a command line or in a log. */
export async function putSecret(w: Wrangler, configPath: string, name: string, key: string, value: string): Promise<void> {
  assertToolName(name);
  const r = await w(["secret", "put", key, "--config", configPath, "--name", name], { input: value, timeoutMs: 2 * 60_000 });
  if (r.code !== 0) throw new Error(`wrangler secret put ${key} failed for ${name}`);
}

/** Deleting the Worker deletes its Durable Object namespace and every object in it. */
export async function deleteWorker(w: Wrangler, name: string): Promise<boolean> {
  assertToolName(name);
  const r = await w(["delete", "--name", name, "--force"], { timeoutMs: 2 * 60_000 });
  return r.code === 0;
}
