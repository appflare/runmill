/**
 * Who sees a run's data: the stricter of the role the run was stamped with
 * when it was created and its task's current `dataRole`, from the Worker's
 * registry for a task the Worker runs and from the app's manifest for one an
 * app serves (see `effectiveDataRole`).
 */
import { DEFAULT_DATA_ROLE, effectiveDataRole, roleMeets, type Role } from "@runmill/engine";
import { listApps } from "./apps";
import { sdkConfig } from "./config";
import { getRegisteredTask } from "./registry";

/** The environment's default, from `createRunmill({ auth: { dataRole } })`. */
export const defaultDataRole = (): Role => sdkConfig().auth?.dataRole ?? DEFAULT_DATA_ROLE;

/** How long an isolate keeps the apps' `dataRole`s before it asks the apps hub again. */
export const APP_ROLES_MS = 60_000;

/** Per environment: every app task's `dataRole`, and when it was read. A Worker serves an environment or two. */
const appRoles = new Map<string, { at: number; roles: Map<string, Role> }>();
const MAX_ENVS = 8;

/** Forget the cached app `dataRole`s, for tests. */
export function clearDataRoleCache(): void {
  appRoles.clear();
}

/**
 * A task's current `dataRole`: its own, else the environment's default, for a
 * task the Worker registers or an app serves; undefined for a task neither
 * knows. A registry that can't be read counts as `admin`, so a lookup that
 * failed never shows data to a lower role than the task may ask for.
 */
export async function currentDataRole(vars: Record<string, unknown>, envName: string, taskId: string): Promise<Role | undefined> {
  const local = getRegisteredTask(taskId);
  if (local !== undefined) return local.def.dataRole ?? defaultDataRole();
  const now = Date.now();
  let cached = appRoles.get(envName);
  if (cached === undefined || now - cached.at >= APP_ROLES_MS || now < cached.at) {
    let apps;
    try {
      apps = await listApps(vars);
    } catch (err) {
      console.warn("[runmill] could not read the apps' dataRoles; treating their runs as admin-only", err);
      return "admin";
    }
    const roles = new Map<string, Role>();
    for (const app of apps) for (const task of app.tasks) roles.set(task.id, task.dataRole ?? defaultDataRole());
    if (!appRoles.has(envName) && appRoles.size >= MAX_ENVS) appRoles.clear();
    cached = { at: now, roles };
    appRoles.set(envName, cached);
  }
  return cached.roles.get(taskId);
}

/**
 * Whether `role` sees the data of a run of `taskId` stamped `stamp`, or of a
 * row of that task. A row with no task is judged as `admin`.
 */
export async function roleSeesData(
  vars: Record<string, unknown>,
  envName: string,
  role: Role,
  taskId: string | undefined,
  stamp?: Role
): Promise<boolean> {
  if (roleMeets(role, "admin")) return true;
  if (taskId === undefined) return false;
  return roleMeets(role, effectiveDataRole(stamp, await currentDataRole(vars, envName, taskId)));
}
