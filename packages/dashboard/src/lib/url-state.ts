/**
 * URL state conventions, shared by every screen.
 *
 * View state lives in the query string through nuqs so a pasted link
 * reproduces what the sender was looking at. Keys are short because they are
 * user visible, and every parser carries a default so an unset key reads the
 * same as the default and nuqs keeps it out of the URL.
 *
 * Two things deliberately stay out of the query string: the run being viewed,
 * which is a route (`/runs/:runId`), and transient selection such as bulk
 * checkbox state, which does not belong in a shared link.
 */
import {
  parseAsArrayOf,
  parseAsBoolean,
  parseAsString,
  parseAsStringLiteral,
  type ParserBuilder,
} from "nuqs";
import type { RunStatus } from "@/lib/api";

/** Every status a run can hold, in the order the filter lists them. */
export const RUN_STATUSES = [
  "running",
  "waiting",
  "completed",
  "failed",
  "canceled",
  "pending-version",
] as const satisfies readonly RunStatus[];


/** Ranges the metrics endpoints accept. Mirrors `MetricsRange` in the engine. */
export const METRICS_RANGES = ["6h", "12h", "24h"] as const;
export type MetricsRange = (typeof METRICS_RANGES)[number];

/** Inspector tabs on the run detail, selected with keys 1 to 3. */
export const INSPECTOR_TABS = ["overview", "detail", "context"] as const;
export type InspectorTab = (typeof INSPECTOR_TABS)[number];

/** How much of the log stream the trace interleaves. */
export const LOG_MODES = ["all", "errors", "off"] as const;
export type LogMode = (typeof LOG_MODES)[number];

/**
 * Columns the runs list hides until the column picker turns them on. The batch
 * key is one of them: most runs carry none, so a column of blanks would cost
 * row density for nothing.
 */
export const DEFAULT_HIDDEN_COLUMNS = ["concurrencyKey", "batch"];

/** `all` reads as unfiltered for the single-value filters. */
export const ANY = "all";

/* ------------------------------------------------------------------- shell */

/** `env`: environment the nav rail is pointed at. */
export const envParser = parseAsString;

/* --------------------------------------------------------------- runs list */

/** `status`: statuses to include. Empty means every status. */
export const statusFilterParser = parseAsArrayOf(
  parseAsStringLiteral(RUN_STATUSES)
).withDefault([]);

/** `task`: task id to filter by, or `all`. */
export const taskFilterParser = parseAsString.withDefault(ANY);

/** `queue`: queue name to filter by, or `all`. */
export const queueFilterParser = parseAsString.withDefault(ANY);

/** `tag`: run tag to filter by, or `all`. */
export const tagFilterParser = parseAsString.withDefault(ANY);

/**
 * `range`: how far back the list looks, as `<n><unit>` with `m`, `h`, or `d`
 * (`"15m"`, `"7d"`). Free text rather than an enum because the created filter
 * accepts any count; a malformed value reads as the default downstream.
 */
export const rangeParser = parseAsString.withDefault("24h");

/** `from`: absolute start of the created window, ISO. Overrides `range`. */
export const createdFromParser = parseAsString.withDefault("");

/** `to`: absolute end of the created window, ISO. Overrides `range`. */
export const createdToParser = parseAsString.withDefault("");

/** `root`: hide runs that were triggered by another run. */
export const rootOnlyParser = parseAsBoolean.withDefault(false);

/** `drifted`: only runs whose replay was seen to drift from their history. */
export const driftedOnlyParser = parseAsBoolean.withDefault(false);

/** `version`: code version (Worker version id or app deployment id) of the latest pass. */
export const codeVersionFilterParser = parseAsString.withDefault("");

/** `morefilters`: the secondary filter row is open. */
export const moreFiltersParser = parseAsBoolean.withDefault(false);

/** `colpicker`: the column picker is open. */
export const columnPickerParser = parseAsBoolean.withDefault(false);

/** `hide`: columns the picker has turned off. */
export const hiddenColumnsParser = parseAsArrayOf(parseAsString).withDefault(
  DEFAULT_HIDDEN_COLUMNS
);

/** `runid`: exact run id typed into the secondary filter row. */
export const runIdFilterParser = parseAsString.withDefault("");

/** `schedule`: schedule id that triggered the run. */
export const scheduleFilterParser = parseAsString.withDefault("");

/** `batch`: batch trigger that started the run. */
export const batchFilterParser = parseAsString.withDefault("");

/** `ckey`: fairness lane the run dispatched through. */
export const concurrencyKeyFilterParser = parseAsString.withDefault("");

/** `ikey`: idempotency key the run was triggered with. */
export const idempotencyKeyFilterParser = parseAsString.withDefault("");

/** Every runs-list key in one object, for `useQueryStates`. */
export const runsListParsers = {
  status: statusFilterParser,
  task: taskFilterParser,
  queue: queueFilterParser,
  tag: tagFilterParser,
  range: rangeParser,
  from: createdFromParser,
  to: createdToParser,
  root: rootOnlyParser,
  drifted: driftedOnlyParser,
  version: codeVersionFilterParser,
  morefilters: moreFiltersParser,
  colpicker: columnPickerParser,
  hide: hiddenColumnsParser,
  runid: runIdFilterParser,
  schedule: scheduleFilterParser,
  batch: batchFilterParser,
  ckey: concurrencyKeyFilterParser,
  ikey: idempotencyKeyFilterParser,
};

/* -------------------------------------------------------------- run detail */

/** `tab`: which inspector tab the right pane shows. */
export const tabParser = parseAsStringLiteral(INSPECTOR_TABS).withDefault("overview");

/** `span`: selected span id. Unset means the run itself is selected. */
export const spanParser: ParserBuilder<string> = parseAsString;

/** `logs`: log lines interleaved into the trace. */
export const logModeParser = parseAsStringLiteral(LOG_MODES).withDefault("all");

/** `expand`: child run spans expanded in the waterfall. */
export const expandedSpansParser = parseAsArrayOf(parseAsString).withDefault([]);

/** `replay`: the replay side sheet is open. */
export const replayOpenParser = parseAsBoolean.withDefault(false);

/** Every run-detail key in one object, for `useQueryStates`. */
export const runDetailParsers = {
  tab: tabParser,
  span: spanParser,
  logs: logModeParser,
  expand: expandedSpansParser,
  replay: replayOpenParser,
};

/* ----------------------------------------------------------------- metrics */

/** `mrange`: range control on the metrics page, kept apart from the list's `range`. */
export const metricsRangeParser = parseAsStringLiteral(METRICS_RANGES).withDefault("24h");

/* ----------------------------------------------------------------- batches */

/**
 * `status`: batch lifecycle to show, or `all`. The batches list reads a
 * directory rather than a time window, so where a batch stands is the filter
 * that replaced the range control the grouping needed.
 */
export const BATCH_STATUSES = ["creating", "running", "settled", "canceled"] as const;
export type BatchListStatus = (typeof BATCH_STATUSES)[number];

export const batchStatusFilterParser = parseAsString.withDefault(ANY);

/* ------------------------------------------------------------ bulk actions */

/** Every lifecycle an action passes through, in the order it passes through them. */
export const BULK_STATUSES = [
  "resolving",
  "awaiting-confirmation",
  "acting",
  "completed",
  "aborted",
] as const;
export type BulkListStatus = (typeof BULK_STATUSES)[number];

/** `kind`: replay, cancel, or `all`. */
export const bulkKindFilterParser = parseAsString.withDefault(ANY);

/** `status`: action lifecycle to show, or `all`. */
export const bulkStatusFilterParser = parseAsString.withDefault(ANY);

/** Every bulk-list key in one object, for `useQueryStates`. */
export const bulkListParsers = {
  kind: bulkKindFilterParser,
  status: bulkStatusFilterParser,
};

/**
 * `outcome`: which of an action's targets the detail page's member table
 * shows, or `all`. Paging state stays component local, like the runs list's
 * window: it is a scroll position rather than a view worth sharing.
 */
export const bulkOutcomeFilterParser = parseAsString.withDefault(ANY);

/* ------------------------------------------------ queues, tasks, schedules */

/**
 * `q`: the one free text box the short list pages carry. Queues and tasks
 * are small enough that a substring match over the fetched list is the whole
 * filter story, so they share the key rather than inventing one each.
 * Schedules are not: dynamic ones can number in the tens of thousands, so
 * that page filters through the route instead.
 */
export const searchParser = parseAsString.withDefault("");

/* --------------------------------------------------------------- schedules */

/**
 * `owner`: owner label (`externalId`) the schedules list is filtered by. The
 * route applies it, and it returns dynamic schedules only, because a schedule
 * defined in code has no owner. The task filter reuses `task`.
 */
export const ownerFilterParser = parseAsString.withDefault("");

/**
 * `stask` and `sid`: the dynamic schedule whose detail sheet is open, by its
 * task and id. Two keys rather than the joined `<task>::<id>` key, because
 * either half may itself contain the separator.
 */
export const scheduleSheetParsers = {
  stask: parseAsString,
  sid: parseAsString,
};

/** `trigger`: task id whose trigger sheet is open on the tasks page. */
export const triggerTaskParser: ParserBuilder<string> = parseAsString;

/* ------------------------------------------------------------------ tokens */

/** `token`: waitpoint token id typed into the lookup box. */
export const tokenIdParser = parseAsString.withDefault("");
