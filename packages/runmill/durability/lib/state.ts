/**
 * Reading the Durable Object state directory straight off disk.
 *
 * The retention campaign has to show that a pruned run's storage is actually
 * gone rather than merely hidden from a listing. That is a statement about
 * bytes on disk, so it reads the bytes.
 *
 * The layout `wrangler dev --persist-to DIR` writes is:
 *
 *   DIR/v3/do/<worker-name>-<class-name>/<object-id>.sqlite
 *
 * An engine object says what it is in one of two places. A run object keeps
 * its record, with its format, environment and run id, on the `run` key of
 * its key-value storage (the `_cf_KV` table), as a V8-serialized value. Every
 * other object keeps its format on the `format_version` row of `_rm_meta`,
 * with its role, environment and key as JSON in that row's `object` column.
 */
import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface ObjectState {
  file: string;
  id: string;
  formatVersion: number | undefined;
  role: string | undefined;
  key: string | undefined;
  env: string | undefined;
  tables: string[];
  /** Row counts for the tables that matter to the retention campaign. */
  rowCounts: Record<string, number>;
}

/** Namespace directories under a persist dir, as `<worker>-<class>` names. */
export function namespaceDirs(persistTo: string): string[] {
  const root = join(persistTo, "v3", "do");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/** Absolute paths of every object database in a namespace directory. */
export function objectFiles(persistTo: string, namespace: string): string[] {
  const dir = join(persistTo, "v3", "do", namespace);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sqlite"))
    .map((f) => join(dir, f))
    .sort();
}

/**
 * A run's record and steps (`_cf_KV`), its own tables, and the rows other
 * roles hold for runs.
 */
const COUNTED = [
  "_cf_KV",
  "run_attempt",
  "run_span",
  "run_version",
  "logs",
  "run_metadata",
  "stream_chunk",
  "run_child",
  "run_session",
  "run_drift",
  "kept_completion",
  "queue_item",
  "index_run",
  "batch_member",
  "bulk_member",
];

/**
 * Read one object. Opened read-only, and every failure is swallowed into
 * `undefined` fields: a database being written by a live process can be
 * momentarily unreadable, and that is not a finding.
 */
export function readObject(file: string, opts: { counts?: boolean } = {}): ObjectState {
  const id = file.split("/").pop()!.replace(/\.sqlite$/, "");
  const base: ObjectState = {
    file,
    id,
    formatVersion: undefined,
    role: undefined,
    key: undefined,
    env: undefined,
    tables: [],
    rowCounts: {},
  };
  let db: Database | undefined;
  try {
    db = new Database(file, { readonly: true });
    const tables = db
      .query(`SELECT name FROM sqlite_master WHERE type='table'`)
      .all() as Array<{ name: string }>;
    base.tables = tables.map((t) => t.name).sort();
    if (base.tables.includes("_rm_meta")) {
      const row = db.query(`SELECT value, object FROM _rm_meta WHERE key = 'format_version'`).get() as
        | { value: string; object: string | null }
        | null;
      if (row) {
        base.formatVersion = Number(row.value);
        const o = row.object === null ? {} : (JSON.parse(row.object) as { role?: string; env?: string; key?: string });
        base.role = o.role;
        base.env = o.env;
        base.key = o.key;
      }
    } else if (base.tables.includes("_cf_KV")) {
      const row = db.query(`SELECT value FROM _cf_KV WHERE key = 'run'`).get() as { value: Uint8Array } | null;
      if (row) {
        const run = readV8(row.value) as { format?: number; env?: string; id?: string };
        base.role = "run";
        base.formatVersion = run.format;
        base.env = run.env;
        // A cancel stored before the run's first start has no id yet.
        base.key = run.id;
      }
    }
    if (opts.counts) {
      for (const table of COUNTED) {
        if (!base.tables.includes(table)) continue;
        try {
          const n = db.query(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number };
          base.rowCounts[table] = n.n;
        } catch {
          // Unreadable mid-write. Leave it out.
        }
      }
    }
  } catch {
    // Locked or torn. Report what was learned, which may be nothing.
  } finally {
    db?.close();
  }
  return base;
}

/**
 * Decode a value V8's serializer wrote: the subset a run record uses (plain
 * objects, arrays, strings, numbers, booleans, and the bytes of a payload).
 * Throws on anything else, which the caller reports as unreadable.
 */
export function readV8(bytes: Uint8Array): unknown {
  let i = 0;
  const byte = () => {
    if (i >= bytes.length) throw new Error("V8 value ends early");
    return bytes[i++]!;
  };
  const varint = () => {
    let out = 0;
    let scale = 1;
    for (;;) {
      const b = byte();
      out += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return out;
      scale *= 128;
    }
  };
  // Padding (0) may come before a tag, to align a two-byte string.
  const tag = () => {
    let t = byte();
    while (t === 0) t = byte();
    return String.fromCharCode(t);
  };
  const text = (encoding: "latin1" | "utf-16le" | "utf-8") => {
    const n = varint();
    const out = Buffer.from(bytes.subarray(i, i + n)).toString(encoding);
    i += n;
    return out;
  };
  /** Key-value pairs up to `end`, then the counts that follow it. */
  const pairs = (end: string, counts: number, set: (k: unknown, v: unknown) => void) => {
    for (;;) {
      if (tag() === end) break;
      i -= 1;
      const k = value();
      set(k, value());
    }
    for (let c = 0; c < counts; c++) varint();
  };
  const value = (): unknown => {
    const t = tag();
    switch (t) {
      case "_":
      case "-":
        return undefined;
      case "0":
        return null;
      case "T":
        return true;
      case "F":
        return false;
      case "I": {
        const z = varint();
        return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
      }
      case "U":
        return varint();
      case "N":
      case "D": {
        const v = new DataView(bytes.buffer, bytes.byteOffset + i, 8).getFloat64(0, true);
        i += 8;
        return v;
      }
      case '"':
        return text("latin1");
      case "c":
        return text("utf-16le");
      case "S":
        return text("utf-8");
      case "o": {
        const o: Record<string, unknown> = {};
        pairs("{", 1, (k, v) => (o[String(k)] = v));
        return o;
      }
      case "A": {
        const n = varint();
        const a: unknown[] = [];
        for (let k = 0; k < n; k++) a.push(value());
        pairs("$", 2, () => {});
        return a;
      }
      case "a": {
        const a: unknown[] = new Array(varint());
        pairs("@", 2, (k, v) => (a[Number(k)] = v));
        return a;
      }
      case "B": {
        const n = varint();
        let v = bytes.slice(i, i + n);
        i += n;
        // A typed array is its buffer, then a view of it.
        if (bytes[i] === 0x56 /* V */) {
          i += 2;
          const offset = varint();
          const length = varint();
          varint(); // flags
          v = v.subarray(offset, offset + length);
        }
        return v;
      }
      default:
        throw new Error(`V8 tag ${JSON.stringify(t)} at byte ${i - 1} is not read here`);
    }
  };
  if (byte() !== 0xff) throw new Error("not a V8-serialized value");
  varint(); // serializer version
  return value();
}

export interface StateSnapshot {
  namespaces: string[];
  objects: ObjectState[];
  /** Object count by role, with `unknown` for objects that say none. */
  byRole: Record<string, number>;
  /** Object count by format version. */
  byVersion: Record<string, number>;
}

/** Read every object under every namespace directory of a persist dir. */
export function snapshotState(persistTo: string, opts: { counts?: boolean } = {}): StateSnapshot {
  const namespaces = namespaceDirs(persistTo);
  const objects: ObjectState[] = [];
  for (const ns of namespaces) {
    for (const file of objectFiles(persistTo, ns)) objects.push(readObject(file, opts));
  }
  const byRole: Record<string, number> = {};
  const byVersion: Record<string, number> = {};
  for (const o of objects) {
    const role = o.role ?? "unknown";
    byRole[role] = (byRole[role] ?? 0) + 1;
    const v = o.formatVersion === undefined ? "none" : `v${o.formatVersion}`;
    byVersion[v] = (byVersion[v] ?? 0) + 1;
  }
  return { namespaces, objects, byRole, byVersion };
}
