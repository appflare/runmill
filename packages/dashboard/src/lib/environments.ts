/**
 * Which environment the dashboard is pointed at.
 *
 * A deployment serves exactly one Runmill environment, the one `RUNMILL_ENV`
 * names, and `GET /api/environment` reports it. Branch environments are
 * separate deployments today, which is why the list holds a single entry; the
 * switcher is shaped for the day the API can enumerate them.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { api, authStore, type EnvironmentInfo } from "@/lib/api";

export interface EnvironmentOption {
  name: string;
  /** True for the environment this mount talks to. */
  current: boolean;
  /** Production is the locked-by-default environment, so the rail marks it. */
  isProduction: boolean;
}

export interface EnvironmentsState {
  /** Undefined until the read resolves, and when the API rejects it. */
  current: EnvironmentOption | undefined;
  environments: EnvironmentOption[];
}

export function useEnvironments(): EnvironmentsState {
  const auth = useSyncExternalStore(authStore.subscribe, authStore.getSnapshot);
  const [info, setInfo] = useState<EnvironmentInfo>();

  useEffect(() => {
    let cancelled = false;
    // A rejected read leaves the switcher unresolved. The key prompt that the
    // same 401 raises is the fix, and entering a key runs this again.
    api.environment
      .get()
      .then((env) => {
        if (!cancelled) setInfo(env);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [auth.version]);

  const environments =
    info === undefined
      ? []
      : [{ name: info.name, current: true, isProduction: info.isProduction }];
  return { current: environments[0], environments };
}
