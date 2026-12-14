/**
 * Finding and deleting what this tool left behind, and nothing else.
 *
 * The account also hosts unrelated production Workers, so the filter is the
 * whole of the safety: a name is deleted only when it matches `TOOL_NAME`
 * exactly (prefix, eight character run id, role), and every delete goes
 * through `deleteWorker`, which checks the name again.
 */
import { isToolName } from "./plan";
import type { DoNamespace } from "./cloudflare";

export interface SweepPlan {
  delete: string[];
  /** How many scripts were left alone. Counted, never named, because they are not ours. */
  untouched: number;
}

export function planSweep(scripts: string[]): SweepPlan {
  const del = scripts.filter(isToolName).sort();
  return { delete: del, untouched: scripts.length - del.length };
}

/** Namespaces still owned by one of our names, which a successful delete would have removed. */
export function orphanNamespaces(namespaces: DoNamespace[]): DoNamespace[] {
  return namespaces.filter((n) => n.script !== undefined && isToolName(n.script));
}

export interface SweepDeps {
  listScripts: () => Promise<string[]>;
  listNamespaces: () => Promise<DoNamespace[]>;
  deleteWorker: (name: string) => Promise<boolean>;
  log: (m: string) => void;
}

export async function sweepRemote(deps: SweepDeps, dryRun: boolean): Promise<{ deleted: string[]; failed: string[]; orphans: DoNamespace[] }> {
  const plan = planSweep(await deps.listScripts());
  deps.log(`${plan.delete.length} runmill-ab Worker(s) found; ${plan.untouched} other script(s) left alone`);
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const name of plan.delete) {
    if (dryRun) {
      deps.log(`  would delete ${name}`);
      continue;
    }
    // Re-checked here as well as inside deleteWorker: two independent gates.
    if (!isToolName(name)) continue;
    if (await deps.deleteWorker(name)) {
      deleted.push(name);
      deps.log(`  deleted ${name}`);
    } else {
      failed.push(name);
      deps.log(`  FAILED to delete ${name}`);
    }
  }
  const orphans = orphanNamespaces(await deps.listNamespaces());
  for (const n of orphans) deps.log(`  namespace ${n.id} still owned by ${n.script}`);
  return { deleted, failed, orphans };
}

export interface DeleteDeps {
  deleteWorker: (name: string) => Promise<boolean>;
  listScripts: () => Promise<string[]>;
  namespacesOf: (name: string) => Promise<string[]>;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Delete one of this run's Workers and confirm from the account's own lists
 * that neither the script nor its Durable Object namespace is left. The
 * lists decide, not wrangler's exit code: a delete of a Worker whose deploy
 * never landed fails and leaves nothing, and a delete that "succeeded" can
 * still leave a namespace. A list that cannot be read is a problem too,
 * never a clean result. Listings can lag a delete, so a leftover is checked
 * again a few times before it counts.
 */
export async function deleteAndVerify(deps: DeleteDeps, name: string, tries = 4): Promise<{ problem?: string; deleted: boolean }> {
  if (!isToolName(name)) throw new Error(`refusing to delete ${JSON.stringify(name)}: not a runmill-ab resource`);
  const ok = await deps.deleteWorker(name);
  let left: string[] = [];
  for (let i = 0; i < tries; i += 1) {
    try {
      const [scripts, namespaces] = await Promise.all([deps.listScripts(), deps.namespacesOf(name)]);
      left = [...(scripts.includes(name) ? [`script ${name}`] : []), ...namespaces.map((id) => `namespace ${id}`)];
    } catch (err) {
      return { deleted: false, problem: `could not confirm ${name} is gone (wrangler delete ${ok ? "succeeded" : "failed"}): ${String(err).slice(0, 200)}` };
    }
    if (left.length === 0) return { deleted: ok };
    if (i + 1 < tries) await deps.sleep(5_000);
  }
  return { deleted: false, problem: `delete of ${name} incomplete (wrangler delete ${ok ? "succeeded" : "failed"}): ${left.join(", ")} still in the account` };
}
