// fileSnapshot.mjs — a parsed, SHARED, read-only snapshot of a JSON store file.
//
// WHY. manta-server's event loop is shared by every client, and the delegate jobs store (~8 MB, hundreds of records) used
// to be read and JSON.parse'd synchronously on EVERY read-only call (per `delegate:job-for-session` RPC, per Fleet read,
// per agents scan): measured 2026-11-30 at ~42% of the main thread, and the box stopped answering. A read-only caller
// does not need its own copy, so it gets one parsed snapshot that is re-read only when the file changed.
//
// KEY. `(mtimeNs, size, ino)` of the file, taken BEFORE the read: a write that lands during the read leaves the cached key
// older than the file, so the next call re-reads (a torn read is never served as current). Every durable store here is
// written temp-file-then-rename, so the inode changes on every write; mtime and size cover an in-place external writer.
// A store's own in-process writer also calls `invalidate(path)` (an mtime can repeat within one clock tick).
//
// SHARED = NOT CLONED. Every caller of `get` receives the same object, so it is FROZEN: a reader that mutates it fails
// loudly instead of corrupting everyone else's view (and, through a later save, the store). The test runners set
// MANTA_FREEZE_SNAPSHOTS=1 and the whole tree is frozen; in production only the shared list and its records are frozen
// (the walk of a whole 8 MB tree costs about as much as the parse it is saving). A caller that mutates and saves must NOT
// use a snapshot — it keeps its own fresh parse.
//
// A missing, unreadable or unparseable file answers `fallback` and is never cached (same as readJsonSync). `getStrict` is the same read for a
// caller that must not mistake an unreadable store for an empty one: a missing file is still `fallback`, anything else throws.

import { readFileSync, statSync } from "node:fs";

/** Freeze `v` and everything reachable from it (iterative: a deep store must not blow the stack). */
export function deepFreeze(v) {
  const stack = [v];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object" || Object.isFrozen(cur)) continue;
    Object.freeze(cur);
    for (const k of Object.keys(cur)) stack.push(cur[k]);
  }
  return v;
}

/** Production freeze: the shared list and each record in it (one level), cheap enough to run on every parse. */
export function freezeShallow(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    for (const item of v) if (item !== null && typeof item === "object") Object.freeze(item);
  }
  return Object.freeze(v);
}

/** The freeze policy of this process: whole tree under the test runners, list + records in production. */
export function defaultFreeze(v) {
  return process.env.MANTA_FREEZE_SNAPSHOTS === "1" ? deepFreeze(v) : freezeShallow(v);
}

const fileKey = (path) => {
  const st = statSync(path, { bigint: true });
  return `${st.mtimeNs}:${st.size}:${st.ino}`;
};

/**
 * @param {{ parse?: (text: string) => any, select?: (parsed: any) => any, validate?: (parsed: any) => boolean,
 *           invalid?: string, freeze?: (v: any) => any, readText?: (path: string) => string, keyOf?: (path: string) => string }} [opts]
 *   `select` shapes what is shared (e.g. the `jobs` list out of the store object); `validate` says whether a parsed file is a
 *   well-formed store (only `getStrict` cares) and `invalid` what its refusal adds; `readText` / `keyOf` are test seams.
 */
export function createFileSnapshotCache({
  parse = JSON.parse,
  select = (parsed) => parsed,
  validate = () => true,
  invalid = null,
  freeze = defaultFreeze,
  readText = (p) => readFileSync(p, "utf-8"),
  keyOf = fileKey,
} = {}) {
  const cache = new Map(); // path -> { key, value, valid }
  const stats = { reads: 0, hits: 0 };
  // One read path for both flavours: the lenient `get` answers `fallback` for any failure, the strict one throws it (a missing file
  // is the only failure that is "empty"). A file that parses but is not a well-formed store is cached for the lenient reader
  // (whatever `select` makes of it) and a failure for the strict one, from the same parse.
  const refusal = (path) => new Error(`${path} is not a well-formed store${invalid ? `: ${invalid}` : ""}`);
  const read = (path, fallback, strict) => {
    let key;
    try {
      key = keyOf(path);
    } catch (e) {
      cache.delete(path); // missing / unreadable: nothing is cached
      if (strict && e?.code !== "ENOENT") throw e;
      return fallback;
    }
    const hit = cache.get(path);
    if (hit && hit.key === key) {
      stats.hits++;
      if (strict && !hit.valid) throw refusal(path);
      return hit.value;
    }
    stats.reads++;
    let value;
    let valid;
    try {
      const parsed = parse(readText(path));
      valid = validate(parsed) !== false;
      value = freeze(select(parsed));
    } catch (e) {
      cache.delete(path);
      if (strict) {
        if (e?.code === "ENOENT") return fallback;
        throw e;
      }
      return fallback;
    }
    cache.set(path, { key, value, valid });
    if (strict && !valid) throw refusal(path);
    return value;
  };
  return {
    stats,
    get: (path, fallback) => read(path, fallback, false),
    /** Like `get`, but a read or parse failure (and a file `validate` refuses) throws; only a MISSING file answers `fallback`. */
    getStrict: (path, fallback) => read(path, fallback, true),
    /** The store's own writer calls this after every write. */
    invalidate(path) {
      cache.delete(path);
    },
  };
}
