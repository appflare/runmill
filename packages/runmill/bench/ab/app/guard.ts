/**
 * The deployed-side guard shared by the A/B fixture and the probe Worker.
 *
 * The tool deploys with `RUNMILL_AB_EXPIRES_AT` set to deploy time plus the
 * wall-time ceiling plus a margin. Once it has passed, every request is
 * refused before it reaches anything else, so a Worker that survived a
 * crashed teardown cannot be driven, by this tool or by anyone who finds the
 * URL. A missing or unreadable expiry fails closed too: a fixture deployed
 * without one is a mistake, and it should not be usable.
 *
 * This file is copied into the base checkout alongside the fixture, so it
 * imports nothing.
 */
export function expiryRefusal(env: unknown, now: number): Response | undefined {
  const raw = (env as Record<string, unknown> | undefined)?.RUNMILL_AB_EXPIRES_AT;
  const expiresAt = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isFinite(expiresAt)) {
    return Response.json({ error: "fixture has no expiry; refusing every request" }, { status: 403 });
  }
  if (now >= expiresAt) {
    return Response.json({ error: "fixture expired; run `bun packages/runmill/bench/ab.ts sweep`" }, { status: 410 });
  }
  return undefined;
}

/** Bearer check for routes the engine's own handler does not cover. Fails closed without a key. */
export function bearerRefusal(req: Request, env: unknown): Response | undefined {
  const key = (env as Record<string, unknown> | undefined)?.RUNMILL_API_KEY;
  if (typeof key !== "string" || key.length === 0) {
    return Response.json({ error: "no key configured" }, { status: 503 });
  }
  if (req.headers.get("Authorization") !== `Bearer ${key}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  return undefined;
}
