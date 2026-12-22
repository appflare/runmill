/**
 * The apps' `dataRole`s an isolate has read, per environment (see
 * `currentDataRole`). Its own module so the registry's writes (`apps.ts`) can
 * drop an environment's entry without importing the reader.
 */
import type { Role } from "@runmill/engine";

/**
 * Per environment: every app task's `dataRole` and the app that serves it,
 * and when they were read. A Worker serves an environment or two.
 */
export const appRoles = new Map<string, { at: number; roles: Map<string, Role>; apps: Map<string, string> }>();

/** Drop what this isolate read of an environment's app `dataRole`s, after the registry changed. */
export function forgetAppRoles(envName: string): void {
  appRoles.delete(envName);
}
