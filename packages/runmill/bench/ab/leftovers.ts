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
