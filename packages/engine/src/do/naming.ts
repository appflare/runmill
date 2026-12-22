import type { BatchId, BulkId, RunId } from "../id";
import { EngineError } from "../errors";

/**
 * Every engine Durable Object uses the same class and namespace. Its
 * environment-prefixed name identifies the object's role and key.
 */
export type DORole =
  | "run"
  | "queue"
  | "index"
  | "schedule"
  | "schedowner"
  | "schedshard"
  | "token"
  | "tokendir"
  | "tag"
  | "alert"
  | "batch"
  | "batchdir"
  | "bulk"
  | "bulkdir"
  | "destroyer"
  | "apps"
  | "pool"
  | "queuedir"
  | "indexdir"
  | "auth"
  | "audit";

export interface ParsedDOName {
  env: string;
  role: DORole;
  /**
   * runId for runs, queue key for queues, `${bucket}:${shard}` for index
   * shards, schedule id for schedules, batch id for batches, bulk action id
   * for bulk actions, and the literal `hub` for the directories.
   */
  key: string;
}

export const runDOName = (env: string, runId: RunId) => `${env}:run:${runId}`;
export const queueDOName = (env: string, queue: string) => `${env}:queue:${queue}`;

/**
 * Queue key of one shard. Shard 0 keeps the plain queue name so a queue that
 * later gains shards keeps dispatching through the object it already has.
 * A queue name must therefore not end in `#` followed by digits.
 */
export const queueShardKey = (queue: string, shard: number) =>
  shard === 0 ? queue : `${queue}#${shard}`;

/** Name the Durable Object holding one shard of a queue. */
export const queueShardDOName = (env: string, queue: string, shard: number) =>
  queueDOName(env, queueShardKey(queue, shard));

/** Queue name behind a shard key such as `emails#2`. */
export function baseQueueName(key: string): string {
  const m = /^(.+)#\d+$/.exec(key);
  return m ? m[1]! : key;
}
export const indexDOName = (env: string, bucket: number, shard: number) =>
  `${env}:index:${bucket}:${shard}`;
/**
 * Name the environment's index directory: every index object (a bucket and a
 * shard) that has storage. An index object joins it just before it creates its
 * storage, and leaves it when retention reclaims that storage, so a walk over
 * the directory reaches every index object that holds a row without waking
 * the thousands of buckets that never held one (see the environment
 * destroyer). An environment destroy forgets the objects it wiped. The
 * directory also keeps when it opened and the legacy bounds the first destroy
 * worked out (see `legacyIndexBounds`), which nothing deletes.
 *
 * `indexdir` starts with `index`, so the parse tries it first.
 */
export const indexDirDOName = (env: string) => `${env}:indexdir:hub`;
export const scheduleDOName = (env: string, scheduleId: string) =>
  `${env}:schedule:${scheduleId}`;
/**
 * Dynamic schedule directory shards. A fixed count, deliberately not a
 * setting: a row lives on the shard its key hashes to, so changing the count
 * would strand every row whose hash moved, and no reader would find it.
 *
 * Sixteen because the shards only take writes when a schedule is created,
 * changed, paused, resumed or deleted, never on a tick, and sixteen objects
 * absorb a bulk import of schedules at sixteen times what one object takes.
 * A listing of everything reads every shard for each page, which is sixteen
 * subrequests: well inside the fifty a Worker on the free plan may make in one
 * request, with room left for the rest of the request.
 */
export const SCHEDULE_DIR_SHARDS = 16;
/**
 * Name the directory of one owner's dynamic schedules: every schedule created
 * with this `externalId`, across tasks. One object per owner is what makes
 * "this user's schedules" one read of one object.
 *
 * `schedowner` and `schedshard` share no prefix with `schedule` or with each
 * other, so they need no special ordering in the parse.
 */
export const scheduleOwnerDOName = (env: string, externalId: string) =>
  `${env}:schedowner:${externalId}`;
/** Name one shard of the environment's directory of every dynamic schedule. */
export const scheduleShardDOName = (env: string, shard: number) =>
  `${env}:schedshard:${shard}`;
/**
 * Name the object that owns one waitpoint token id: the run parked on it, and
 * any completion buffered for it before a run got there.
 */
export const tokenDOName = (env: string, tokenId: string) => `${env}:token:${tokenId}`;
/**
 * Name the environment's waitpoint token directory, which lists the tokens
 * that are outstanding or holding a buffered completion.
 *
 * The directory has a role of its own rather than living at a reserved key
 * inside the `token` role, because a token id is whatever the caller chose: a
 * user token literally named "directory" or "hub" is legitimate and must keep
 * its own object. `${env}:tokendir:` cannot collide with `${env}:token:`.
 *
 * One object per environment holds the whole listing. That assumes waitpoint
 * churn is human scale, which is what a waitpoint is: something a person, a
 * webhook, or another system completes. The row cap keeps a runaway producer
 * from growing the object without bound, and nothing on the correctness path
 * reads the directory, so a busy environment loses listing completeness rather
 * than work.
 */
export const tokenDirDOName = (env: string) => `${env}:tokendir:hub`;
/** Name the object that stores a tag's run statuses and subscriber sockets. */
export const tagDOName = (env: string, tag: string) => `${env}:tag:${tag}`;
/** Name the environment's alert hub. */
export const alertDOName = (env: string) => `${env}:alert:hub`;
/**
 * Name the object that owns one batch: its member specs, the child runs it
 * created, their outcomes, and the counters that decide when the batch is
 * done. One object per batch is what makes a batch of any size cost the
 * waiting parent a single wake.
 *
 * The key is always a `batch_` TypeID, so this name is unambiguous: nothing
 * else in the grammar produces a `${env}:batch:` prefix, and a batch id cannot
 * be a caller-chosen string the way a waitpoint token id can.
 */
export const batchDOName = (env: string, batchId: BatchId) => `${env}:batch:${batchId}`;
/**
 * Name the environment's batch directory, which lists the batches that have
 * been started, newest first.
 *
 * The directory has a role of its own for the same reason the waitpoint and
 * bulk directories do, and its name carries the same trap: `batchdir` starts
 * with `batch`, so the parse must try the longer role first. A batch key is
 * always a TypeID and could never be the string "hub", but keeping the roles
 * apart keeps the two objects' schemas and lifetimes apart too, which matters
 * here more than anywhere: a settled batch object is pruned on the retention
 * period and its directory row is what outlives it.
 */
export const batchDirDOName = (env: string) => `${env}:batchdir:hub`;
/**
 * Name the object that owns one bulk action: the runs it resolved, the outcome
 * of each one, and the counters a progress view reads. One object per action is
 * what lets an action of any size drain on its own alarm without a caller
 * holding a request open.
 *
 * The key is always a `bulk_` TypeID, so nothing else in the grammar produces a
 * `${env}:bulk:` prefix.
 */
export const bulkDOName = (env: string, bulkId: BulkId) => `${env}:bulk:${bulkId}`;
/**
 * Name the environment's bulk action directory, which lists the actions that
 * have been started, newest first.
 *
 * The directory has a role of its own for the same reason the waitpoint
 * directory does, and its name has the same trap: `bulkdir` starts with `bulk`,
 * so the parse must try the longer role first. Unlike a token id, a bulk action
 * key is always a TypeID and could never be the string "hub", but keeping the
 * roles separate keeps the two objects' schemas and lifetimes apart.
 */
export const bulkDirDOName = (env: string) => `${env}:bulkdir:hub`;
/**
 * Name the object that retires this environment: the walk's cursor, its
 * counters, and the queues, schedules, tags, and tokens it still has to reach.
 *
 * One object per environment is what makes a second destroy of an environment
 * already being destroyed join the walk in flight instead of forking a second
 * one. Nothing else needs a lock, because two callers addressing one object are
 * already serialized by it.
 *
 * It is also the one object a destroy leaves behind, holding the receipt of
 * what it wiped. `destroyer` shares no prefix with any other role, so it needs
 * no special ordering in the parse.
 */
export const destroyerDOName = (env: string) => `${env}:destroyer:hub`;
/**
 * Name the environment's app registry: which apps serve task code over HTTP,
 * at what URL, and which tasks each one declared. One object per environment,
 * because a task id has to be unique across every app of the environment and
 * one object is what enforces that.
 */
export const appsDOName = (env: string) => `${env}:apps:hub`;
/**
 * Name the environment's runner pool: the control sockets of every connected
 * runner, what each one can take, and the passes waiting for one. One object
 * per environment, because placement needs to see every runner at once.
 */
export const poolDOName = (env: string) => `${env}:pool:hub`;
/**
 * Name the environment's queue directory: every queue shard that has admitted
 * work. Configuration names the queues a deploy dispatches through, but a run
 * outlives the deploy that queued it, and a queue whose task was removed or
 * renamed still holds that task's runs. This is what still names that queue.
 * It only grows, by one row the first time a shard admits an item, so it is a
 * listing of a few rows per queue that nothing has to keep in step.
 *
 * `queuedir` starts with `queue`, so the parse tries it first, the same way it
 * tries `tokendir` before `token`.
 */
export const queueDirDOName = (env: string) => `${env}:queuedir:hub`;

/**
 * Name the environment's sign-in hub: browser sessions, CLI sessions and
 * single-use sign-in links, each stored by the SHA-256 of its secret. One
 * object per environment, because revoking every session of one principal
 * has to see them all, and sign-in is human scale. `auth` shares no prefix
 * with any other role.
 */
export const authDOName = (env: string) => `${env}:auth:hub`;

/**
 * Name the environment's audit log: who did what, one row per human-scale
 * action, appended by the handler after the action succeeds. One object per
 * environment, because its entries are ordered within the environment and
 * people act at human scale; machine triggers stay off it (see `audit.ts`).
 * `audit` shares no prefix with any other role (`auth` is not a prefix of
 * it, nor it of `auth`).
 */
export const auditDOName = (env: string) => `${env}:audit:hub`;

export function parseDOName(name: string): ParsedDOName {
  // The role segment marks the end of the environment name. The key runs to
  // the end of the string, so a sharded queue key such as `emails#2` parses
  // whole and rebuilds the same name.
  // `queuedir` precedes `queue`, `indexdir` precedes `index`, `tokendir`
  // precedes `token`, `batchdir` precedes `batch`, and `bulkdir` precedes
  // `bulk` in the alternation, so in each pair the longer role wins without
  // relying on backtracking. Those are the only five pairs where one role is a
  // prefix of another, so the rest of the alternation may stay in any order.
  const m =
    /^(.+?):(run|queuedir|queue|indexdir|index|schedule|schedowner|schedshard|tokendir|token|tag|alert|batchdir|batch|bulkdir|bulk|destroyer|apps|pool|auth|audit):(.+)$/.exec(
      name
    );
  if (!m) throw new EngineError(`unrecognized runmill DO name: "${name}"`);
  return { env: m[1]!, role: m[2] as DORole, key: m[3]! };
}
