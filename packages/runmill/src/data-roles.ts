/**
 * Who sees a run's data: the stricter of the role the run was stamped with
 * when it was created and its task's current `dataRole`, from the Worker's
 * registry for a task the Worker runs and from the app's manifest for one an
 * app serves (see `effectiveDataRole`).
 */
import { DEFAULT_DATA_ROLE, effectiveDataRole, roleMeets, type Role } from "@runmill/engine";
import { appRoles } from "./app-roles-cache";
import { listApps } from "./apps";
import { sdkConfig } from "./config";
import { getRegisteredTask } from "./registry";

/** The environment's default, from `createRunmill({ auth: { dataRole } })`. */
export const defaultDataRole = (): Role => sdkConfig().auth?.dataRole ?? DEFAULT_DATA_ROLE;

/** How long an isolate keeps the apps' `dataRole`s before it asks the apps hub again. */
export const APP_ROLES_MS = 60_000;

const MAX_ENVS = 8;

/** Forget the cached app `dataRole`s, for tests. */
export function clearDataRoleCache(): void {
  appRoles.clear();
}

/**
 * What the apps hub says about the tasks apps serve, from this isolate's
 * cache when it was read within a minute: each task's `dataRole` and app.
 * Undefined when the hub can't be read.
 */
async function appTasks(
  vars: Record<string, unknown>,
  envName: string
): Promise<{ roles: Map<string, Role>; apps: Map<string, string> } | undefined> {
  const now = Date.now();
  let cached = appRoles.get(envName);
  if (cached === undefined || now - cached.at >= APP_ROLES_MS || now < cached.at) {
    let apps;
    try {
      apps = await listApps(vars);
    } catch (err) {
      console.warn("[runmill] could not read the apps' dataRoles; treating their runs as admin-only", err);
      return undefined;
    }
    const roles = new Map<string, Role>();
    const owners = new Map<string, string>();
    for (const app of apps) {
      for (const task of app.tasks) {
        roles.set(task.id, task.dataRole ?? defaultDataRole());
        owners.set(task.id, app.app);
      }
    }
    if (!appRoles.has(envName) && appRoles.size >= MAX_ENVS) appRoles.clear();
    cached = { at: now, roles, apps: owners };
    appRoles.set(envName, cached);
  }
  return cached;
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
  const tasks = await appTasks(vars, envName);
  if (tasks === undefined) return "admin";
  return tasks.roles.get(taskId);
}

/**
 * The app that serves `taskId`, or undefined for a task the Worker registers,
 * one nobody serves, or when the apps hub can't be read: no app's grant
 * reaches a task this can't name.
 */
export async function appOfTask(vars: Record<string, unknown>, envName: string, taskId: string): Promise<string | undefined> {
  if (getRegisteredTask(taskId) !== undefined) return undefined;
  return (await appTasks(vars, envName))?.apps.get(taskId);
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
