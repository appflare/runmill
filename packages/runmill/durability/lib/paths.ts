/**
 * Where the durability tools find the repository and keep their scratch
 * state. The repository is found from this file's place in it, so the tools
 * run from any checkout. Scratch state (persisted engine storage, logs,
 * results) goes under `RUNMILL_DUR_DIR`, or `/tmp/runmill-dur` without it,
 * and never inside the repository.
 */
import { fileURLToPath } from "node:url";

/** The repository root: this file is `packages/runmill/durability/lib/paths.ts`. */
export const REPO = fileURLToPath(new URL("../../../../", import.meta.url)).replace(/\/$/, "");
/** The durability fixture app. */
export const APP = `${REPO}/packages/runmill/durability/app`;
/** The repository's own wrangler. */
export const WRANGLER = `${REPO}/node_modules/.bin/wrangler`;
/** Root of every tool's scratch state. */
export const SCRATCH = process.env.RUNMILL_DUR_DIR || "/tmp/runmill-dur";
