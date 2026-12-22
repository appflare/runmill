/**
 * The signed-in role, and what it may do, from the same route table the
 * handler enforces (`requiredRole` in `runmill/client`). The page hides what
 * the role can't do; the server refuses it regardless.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { requiredRole } from "runmill/client";
import { api, authStore, type AuthMe } from "@/lib/api";

export type Role = "viewer" | "operator" | "admin";

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

const isRole = (value: unknown): value is Role => value === "viewer" || value === "operator" || value === "admin";

/** Whether `role` is at least `need`. */
export const roleMeets = (role: Role, need: Role): boolean => RANK[role] >= RANK[need];

/** One `GET /api/auth/me` per sign-in, shared by every component that asks. */
let cached: { version: number; me: Promise<AuthMe | undefined> } | undefined;

function meFor(version: number): Promise<AuthMe | undefined> {
  if (cached?.version !== version) {
    cached = { version, me: api.auth.me().catch(() => undefined) };
  }
  return cached.me;
}

/**
 * The signed-in principal's role, or `undefined` until it is known. Until
 * then, callers hide what needs a role, so nothing appears that then goes.
 */
export function useRole(): Role | undefined {
  const auth = useSyncExternalStore(authStore.subscribe, authStore.getSnapshot);
  const [role, setRole] = useState<Role | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    void meFor(auth.version).then((me) => {
      if (cancelled) return;
      const r = me?.principal?.role;
      setRole(isRole(r) ? r : undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [auth.version]);
  return role;
}

/** Whether `role` may call `method` on `path` (below the mount), as the route table says. */
export function may(role: Role | undefined, method: string, path: string): boolean {
  if (role === undefined) return false;
  const need = requiredRole(method, path);
  return need === undefined || roleMeets(role, need);
}

/** What a redacted field reads as. */
export const HIDDEN_FOR_ROLE = "hidden for your role";

/** Whether a response's `redacted` list names `field`, or a field under it. */
export const isRedacted = (redacted: readonly string[] | undefined, field: string): boolean =>
  redacted !== undefined && redacted.some((f) => f === field || f.startsWith(`${field}.`));
