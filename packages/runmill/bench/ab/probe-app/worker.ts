/**
 * The calibration probe: a tiny Worker and Durable Object class of its own,
 * not the engine, that measures from inside Cloudflare the costs a local
 * simulation has to assume.
 *
 * - worker-do:     Worker -> Durable Object RPC round trip, warm object.
 * - do-do-warm:    Durable Object -> Durable Object RPC, the same warm peer.
 * - do-do-fresh:   Durable Object -> Durable Object RPC to an object never used
 *                  before, so instantiation is inside the sample.
 * - write-rpc:     a SQL write followed at once by an RPC to the warm peer. The
 *                  output gate holds the outgoing call until the write is
 *                  durable, so this minus do-do-warm is the gate's cost.
 *
 * Timing uses `Date.now()`, which inside Workers advances only across I/O and
 * at millisecond resolution. Every sample here spans an I/O boundary, so each
 * is a real elapsed time, rounded to the millisecond; means over a few
 * hundred samples carry the sub-millisecond part.
 *
 * Each request takes at most 100 samples, well inside the subrequest limit.
 */
import { DurableObject } from "cloudflare:workers";
import { bearerRefusal, expiryRefusal } from "../app/guard";

interface Env {
  PROBE: DurableObjectNamespace<Probe>;
  RUNMILL_API_KEY?: string;
  RUNMILL_AB_EXPIRES_AT?: string;
}

const MAX_SAMPLES = 100;

async function coloFromTrace(): Promise<string | undefined> {
  try {
    const text = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text();
    return /^colo=(\w+)$/m.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

export class Probe extends DurableObject<Env> {
  // No constructor write: a fresh object's first answer would wait on the
  // output gate for it, and do-do-fresh would measure a write it never asked
  // for. The table is made only on the object that runs write-rpc.
  ping(): number {
    return Date.now();
  }

  colo(): Promise<string | undefined> {
    return coloFromTrace();
  }

  /** Runs on the caller object; times calls out to peers. */
  async sample(kind: "do-do-warm" | "do-do-fresh" | "write-rpc", n: number, tag: string): Promise<number[]> {
    const count = Math.min(Math.max(1, n), MAX_SAMPLES);
    const warm = this.env.PROBE.get(this.env.PROBE.idFromName(`peer-${tag}`));
    if (kind === "write-rpc") {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS w (i INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL)");
    }
    // Settles the table write and warms the peer before the first sample.
    await warm.ping();
    const out: number[] = [];
    for (let i = 0; i < count; i += 1) {
      if (kind === "do-do-fresh") {
        const fresh = this.env.PROBE.get(this.env.PROBE.newUniqueId());
        const t = Date.now();
        await fresh.ping();
        out.push(Date.now() - t);
      } else if (kind === "write-rpc") {
        const t = Date.now();
        this.ctx.storage.sql.exec("INSERT INTO w (at) VALUES (?)", t);
        await warm.ping();
        out.push(Date.now() - t);
      } else {
        const t = Date.now();
        await warm.ping();
        out.push(Date.now() - t);
      }
    }
    return out;
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const refused = expiryRefusal(env, Date.now()) ?? bearerRefusal(req, env);
    if (refused !== undefined) return refused;

    const url = new URL(req.url);
    const workerColo = (req as Request & { cf?: { colo?: string } }).cf?.colo;
    if (url.pathname === "/probe/health") {
      return Response.json({ ok: true, workerColo });
    }
    if (url.pathname === "/probe/colo") {
      const tag = (url.searchParams.get("tag") ?? "default").replace(/[^a-z0-9-]/gi, "").slice(0, 32);
      const caller = env.PROBE.get(env.PROBE.idFromName(`caller-${tag}`));
      return Response.json({ workerColo, doColo: await caller.colo() });
    }
    if (url.pathname === "/probe/sample" && req.method === "POST") {
      const kind = url.searchParams.get("kind") ?? "";
      const n = Math.min(Math.max(1, Number(url.searchParams.get("n") ?? "100") || 100), MAX_SAMPLES);
      const tag = (url.searchParams.get("tag") ?? "default").replace(/[^a-z0-9-]/gi, "").slice(0, 32);
      if (kind === "worker-do") {
        const target = env.PROBE.get(env.PROBE.idFromName(`target-${tag}`));
        await target.ping();
        const samples: number[] = [];
        for (let i = 0; i < n; i += 1) {
          const t = Date.now();
          await target.ping();
          samples.push(Date.now() - t);
        }
        return Response.json({ kind, workerColo, samples });
      }
      if (kind === "do-do-warm" || kind === "do-do-fresh" || kind === "write-rpc") {
        const caller = env.PROBE.get(env.PROBE.idFromName(`caller-${tag}`));
        return Response.json({ kind, workerColo, samples: await caller.sample(kind, n, tag) });
      }
      return Response.json({ error: `unknown kind ${kind}` }, { status: 400 });
    }
    return new Response("runmill ab probe", { status: 404 });
  },
};
