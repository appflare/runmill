/**
 * Start and read bulk actions from application code.
 *
 * A bulk action replays or cancels runs that already exist, either a selection
 * of run ids or everything a filter matches. Each action is an object of its
 * own, `${env}:bulk:<bulkId>`, which resolves its targets,
 * drains them on its own alarm, and records one outcome per target. Starting an
 * action returns as soon as the record exists, so a caller never holds a
 * request open for the work.
 *
 * A bulk action is not a batch: a batch is runs created together by code, and a
 * bulk replay mints ordinary runs that record what they were replayed from.
 *
 * A filter action pauses at `awaiting-confirmation` holding the true matched
 * count until `bulk.confirm` proceeds or `bulk.abort` discards it. A selection
 * action skips that pause, because its caller already chose the runs.
 */
import {
  bulkDOName,
  bulkDirDOName,
  isRunId,
  newBulkId,
  retryDOCall,
  EngineError,
  BULK_MAX_SELECTION,
  type BulkDetail,
  type BulkDirectoryRow,
  type BulkFilter,
  type BulkId,
  type BulkKind,
  type BulkMemberPage,
  type BulkMemberQuery,
  type BulkRecord,
  type BulkStartResult,
  type RunId,
} from "@runmill/engine";
import { resolveTarget } from "./env";

// Response shapes live in the engine so the Worker SDK and the browser client
// name them once. They are re-exported here because this is where a caller
// looks for them.
export type {
  BulkDetail,
  BulkDirectoryRow,
  BulkFilter,
  BulkId,
  BulkKind,
  BulkMemberRow,
  BulkMemberState,
  BulkOutcome,
  BulkRecord,
  BulkRetrying,
  BulkSkipReason,
  BulkSource,
  BulkStartResult,
  BulkStatus,
} from "@runmill/engine";

/**
 * What to act on: the run ids themselves, or a filter the action resolves from
 * the index. There is no cap on either. A single `POST /api/bulk` body is
 * limited to `BULK_MAX_SELECTION` ids to keep request parsing sane, and a
 * caller with more posts several actions; a direct SDK call takes the same
 * bound so the two surfaces behave alike.
 */
export type BulkTarget = RunId[] | { filter: BulkFilter };

export interface BulkStartOptions {
  /** Label for listings. Without one, a name is generated from kind and count. */
  name?: string;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

export interface BulkGetOptions extends BulkMemberQuery {
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

export interface BulkListOptions {
  /** Actions to return, newest first. Defaults to 100, capped at 500. */
  limit?: number;
  /** Worker bindings to use when called outside `withRunmill`. */
  env?: unknown;
}

interface BulkStub {
  createBulk(args: {
    env: string;
    bulkId: BulkId;
    kind: BulkKind;
    name?: string;
    runIds?: RunId[];
    filter?: BulkFilter;
  }): Promise<BulkRecord>;
  bulkRecord(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  bulkMembers(args: {
    env: string;
    bulkId: BulkId;
    cursor?: number;
    limit?: number;
  }): Promise<BulkMemberPage>;
  confirmBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  abortBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
  kickBulk(args: { env: string; bulkId: BulkId }): Promise<BulkRecord | undefined>;
}

interface BulkDirectoryStub {
  listBulk(args: { env: string; limit?: number }): Promise<BulkDirectoryRow[]>;
}

const bulkStub = (ns: DurableObjectNamespace, envName: string, bulkId: BulkId): BulkStub =>
  ns.get(ns.idFromName(bulkDOName(envName, bulkId))) as unknown as BulkStub;

/**
 * Reject a selection before it reaches the object. A malformed id would resolve
 * to a run that cannot exist, which would read as a skipped target rather than
 * as the typo it is.
 */
function checkSelection(runIds: RunId[]): void {
  if (runIds.length === 0) throw new EngineError("bulk action needs at least one run id");
  if (runIds.length > BULK_MAX_SELECTION) {
    throw new EngineError(
      `bulk action takes at most ${BULK_MAX_SELECTION} run ids per call (got ${runIds.length}). ` +
        "Post several actions, or use a filter, which has no bound."
    );
  }
  for (let i = 0; i < runIds.length; i++) {
    if (!isRunId(runIds[i]!)) {
      throw new EngineError(`bulk action run id at ${i} is malformed: "${runIds[i]}"`);
    }
  }
}

/**
 * Create one action and return its id. Everything after the record exists, the
 * resolve of a filter and the drain of the targets, happens on the action's own
 * alarm.
 */
export async function startBulk(
  kind: BulkKind,
  target: BulkTarget,
  opts: BulkStartOptions = {}
): Promise<BulkStartResult> {
  const { envName, ns } = resolveTarget(opts.env, `bulk.${kind}`);
  const bulkId = newBulkId();
  const selection = Array.isArray(target);
  if (selection) checkSelection(target);
  await retryDOCall(() =>
    bulkStub(ns, envName, bulkId).createBulk({
      env: envName,
      bulkId,
      kind,
      name: opts.name,
      runIds: selection ? target : undefined,
      filter: selection ? undefined : target.filter,
    })
  );
  return { bulkId };
}

export const bulk = {
  /**
   * Replay every target: each one starts a new run of the same task with the
   * same payload and tags, recording the source in `RunSnapshot.replayOf`. The
   * created run id is recorded on the member, so `bulk.get` links source to
   * replay.
   */
  replay(target: BulkTarget, opts: BulkStartOptions = {}): Promise<BulkStartResult> {
    return startBulk("replay", target, opts);
  },

  /**
   * Cancel every target. A run that had already reached a terminal state is
   * skipped with the reason `already-terminal`, which is not a failure: the
   * run is stopped, which is what was asked. A run id with no object behind it
   * is skipped as `run-not-found`, and a run that is still queued and has never
   * been dispatched looks the same: `runs.cancel` reaches those by sweeping
   * every queue shard, which costs too much to repeat per target. Every run a
   * filter resolves has started, so this only affects a hand-built selection.
   */
  cancel(target: BulkTarget, opts: BulkStartOptions = {}): Promise<BulkStartResult> {
    return startBulk("cancel", target, opts);
  },

  /**
   * One action's live record with a page of its targets, or `undefined` when
   * no action holds the id. Pass the returned `cursor` for the next page.
   */
  async get(bulkId: BulkId, opts: BulkGetOptions = {}): Promise<BulkDetail | undefined> {
    const { envName, ns } = resolveTarget(opts.env, "bulk.get");
    const record = await retryDOCall(() =>
      bulkStub(ns, envName, bulkId).bulkRecord({ env: envName, bulkId })
    );
    if (!record) return undefined;
    const page = await retryDOCall(() =>
      bulkStub(ns, envName, bulkId).bulkMembers({
        env: envName,
        bulkId,
        cursor: opts.cursor,
        limit: opts.limit,
      })
    );
    return { bulk: record, members: page.members, cursor: page.cursor };
  },

  /**
   * Actions in this environment, newest first. The directory is written best
   * effort and capped at `BULK_DIRECTORY_CAP` rows, so treat the list as a view
   * rather than a ledger; `bulk.get` is the authority on one action.
   */
  async list(opts: BulkListOptions = {}): Promise<BulkDirectoryRow[]> {
    const { envName, ns } = resolveTarget(opts.env, "bulk.list");
    const dir = ns.get(
      ns.idFromName(bulkDirDOName(envName))
    ) as unknown as BulkDirectoryStub;
    return retryDOCall(() => dir.listBulk({ env: envName, limit: opts.limit }));
  },

  /**
   * Let a filter action act on what it resolved. Confirming an action that is
   * not awaiting confirmation returns its record unchanged.
   */
  async confirm(bulkId: BulkId, opts: { env?: unknown } = {}): Promise<BulkRecord | undefined> {
    const { envName, ns } = resolveTarget(opts.env, "bulk.confirm");
    return retryDOCall(() => bulkStub(ns, envName, bulkId).confirmBulk({ env: envName, bulkId }));
  },

  /**
   * Stop an action. Before it acts this discards it; while it is acting it
   * stops issuing new operations and records the rest as skipped. Operations
   * already issued are not undone.
   */
  async abort(bulkId: BulkId, opts: { env?: unknown } = {}): Promise<BulkRecord | undefined> {
    const { envName, ns } = resolveTarget(opts.env, "bulk.abort");
    return retryDOCall(() => bulkStub(ns, envName, bulkId).abortBulk({ env: envName, bulkId }));
  },

  /**
   * Run one action's tick now and report its fresh record, or `undefined` when
   * no object carries the id.
   *
   * An action resolves a filter and drains its targets across many ticks of its
   * own alarm, holding its place in a cursor. If that alarm is lost, which is
   * what a local `wrangler dev` restart does to every persisted alarm, the
   * cursor is still right and nothing advances it: the action sits in
   * `resolving` looking busy and making no progress. One nudge restarts it, and
   * the tick re-arms the alarm.
   *
   * Safe to call on a healthy action, which is why it takes no confirmation:
   * the tick is the work the alarm was going to do anyway.
   */
  async kick(bulkId: BulkId, opts: { env?: unknown } = {}): Promise<BulkRecord | undefined> {
    const { envName, ns } = resolveTarget(opts.env, "bulk.kick");
    return retryDOCall(() => bulkStub(ns, envName, bulkId).kickBulk({ env: envName, bulkId }));
  },
};
