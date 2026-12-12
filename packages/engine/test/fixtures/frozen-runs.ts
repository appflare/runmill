/**
 * Run objects as an engine at each format left them, frozen as rows: a run
 * parked on an hour's sleep after a failed body attempt, holding completed
 * steps, a finished child, logs and metadata. Never edit an entry. Any later
 * rung must migrate these rows, on either layout, to an object the engine
 * opens, reads and finishes the run on (see `layout.test.ts`). A format that
 * changes how a run is stored adds its own entry, dumped from a run of the
 * `upgrade-mix` task once the rung is written.
 *
 * The identity row is left out: each layout names its object its own way.
 */
type Value = string | number | null;

export interface FrozenRun {
  env: string;
  runId: string;
  /** Rows by table, every column, as `SELECT *` read them. */
  rows: Record<string, Record<string, Value>[]>;
}

export const FROZEN_RUNS: Record<number, FrozenRun> = {
  32: {
    env: "frozen32",
    runId: "run_frozen32",
    rows: {
      _rm_meta: [
        { key: "clock_offset", value: "2000" },
        { key: "format_version", value: "32" },
      ],
      logs: [
        { seq: 1, pass: 1, level: "info", message: "past a", data: "{\"json\":{\"a\":\"a\"}}", at: 1797065199612 },
        { seq: 2, pass: 2, level: "info", message: "past a", data: "{\"json\":{\"a\":\"a\"}}", at: 1797065201655 },
        { seq: 3, pass: 3, level: "info", message: "past a", data: "{\"json\":{\"a\":\"a\"}}", at: 1797065201691 },
      ],
      memo: [
        { key: "$spawn:simple/p:c71451f9fe7f271018e348a648ae51fa#0", id: "$spawn", kind: "step", seq: 1, status: "completed", attempts: 1, result: "{\"json\":{\"runIds\":[\"run_6p97yt3zvee1wrxt78q6vr0y18\"],\"order\":1}}", error: null, resume_at: null, token_id: null, aborted: 0, created_at: 1797065201656, body_attempt: 1, span: "{\"seq\":2,\"execution\":1,\"attempt\":2,\"pass\":2,\"started_at\":1797065201656,\"ended_at\":1797065201675,\"status\":\"completed\"}" },
        { key: "3377ae96#0", id: "$sleep", kind: "sleep", seq: 3, status: "pending", attempts: 0, result: null, error: null, resume_at: 1797068801692, token_id: null, aborted: 0, created_at: 1797065201692, body_attempt: 1, span: "{\"seq\":4,\"execution\":1,\"attempt\":2,\"pass\":3,\"started_at\":1797065201692,\"status\":\"waiting\",\"resume_at\":1797068801692}" },
        { key: "76ff904a#0", id: "$token:$child:run_6p97yt3zvee1wrxt78q6vr0y18", kind: "token", seq: -1, status: "completed", attempts: 0, result: "{\"json\":{\"ok\":true,\"output\":8}}", error: null, resume_at: null, token_id: "$child:run_6p97yt3zvee1wrxt78q6vr0y18", aborted: 0, created_at: 1797065201676, body_attempt: 1, span: "{\"seq\":3,\"execution\":1,\"attempt\":2,\"pass\":2,\"started_at\":1797065201676,\"status\":\"completed\",\"ended_at\":1797065201692}" },
        { key: "e40c292c#0", id: "a", kind: "step", seq: 0, status: "completed", attempts: 1, result: "{\"json\":\"a\"}", error: null, resume_at: null, token_id: null, aborted: 0, created_at: 1797065199607, body_attempt: 0, span: "{\"seq\":1,\"execution\":1,\"attempt\":1,\"pass\":1,\"started_at\":1797065199607,\"ended_at\":1797065199609,\"status\":\"completed\"}" },
      ],
      run: [
        { id: "run_frozen32", task_id: "upgrade-mix", status: "waiting", payload: "{\"json\":{\"key\":\"frozen32\"}}", output: null, error: null, run_attempts: 1, run_format: 1, created_at: 1797065199588, updated_at: 1797065201692, tags: null, dequeued_at: null, started_at: 1797065199601, finished_at: null, info: "{}", pass: 3, pass_lease: "3:", dispatch_lease: null, attempt: "{\"attempt\":2,\"started_at\":1797065201654}", version: "{\"pass\":1,\"version\":null,\"tag\":null,\"source\":null,\"app\":null,\"at\":1797065199601}", duties: null, prune_at: null, index_state: "{\"at\":\"frozen32:index:499184:0\"}" },
      ],
      run_attempt: [
        { attempt: 1, started_at: 1797065199601, ended_at: 1797065199640, error: "{\"name\":\"Error\",\"message\":\"first attempt fails\"}" },
      ],
      run_child: [
        { run_id: "run_6p97yt3zvee1wrxt78q6vr0y18", task_id: "simple", created_at: 1797065201675, waited: 1 },
      ],
      run_metadata: [
        { key: "events", value: "{\"json\":[\"child\"]}" },
        { key: "stage", value: "{\"json\":\"a\"}" },
      ],
    },
  },
};
