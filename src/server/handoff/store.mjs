// handoff/store.mjs — what makes a save of the handoff state cheap (spec 2026-12-26-handoff-cheap-saves.md).
//
// A finished record moves to its own small file (`handoff-records/<id>.json`); `handoffs.json` keeps its name and
// shape and holds only what is still moving, plus the links. It stays the only place where a step becomes durable.
//
// THE ONE RULE: a record leaves `handoffs.json` only once its own file is flushed to disk and identical to it.
// A record file is only ever given bytes that already landed in a save, and on start the main file always wins.
//
// "Identical" is computed at every snapshot, never flagged: some code changes a record without announcing it.

import { readFileSync, readdirSync } from "node:fs";
import { mkdir, open, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readJsonSync, writeJsonAtomic } from "../jsonStore.mjs";
import { continuationUnconsumed } from "./state.mjs";

/** Only such an id is ever used as a file name. */
const SAFE_ID = /^hof_[0-9a-z]{20}$/;
const MOVING_STATES = ["requested", "generating", "starting"];
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

/** Nothing will change it by itself and nobody still has to consume its continuation. */
function finished(rec, continuations) {
  if (MOVING_STATES.includes(rec.state)) return false;
  // a written text whose start is still to come: `recover()` takes it up, so it is not finished
  if (rec.state === "ready" && rec.internal?.writing) return false;
  return !continuationUnconsumed(rec.successorId ? continuations?.[rec.successorId] : null);
}

/** A record's small fields as JSON, its long strings by themselves (compared by equality: cheaper than serialising them). */
function fingerprint(rec) {
  return {
    small: JSON.stringify({ ...rec, text: undefined, internal: rec.internal && { ...rec.internal, body: undefined, textOverride: undefined } }),
    text: rec.text,
    body: rec.internal?.body,
    textOverride: rec.internal?.textOverride,
  };
}
function matches(filed, rec) {
  if (filed.text !== rec.text || filed.body !== rec.internal?.body || filed.textOverride !== rec.internal?.textOverride) return false;
  return filed.small === fingerprint(rec).small;
}

/** The real file operations: `file` is handoffs.json, `dir` the folder of the record files (0700, files 0600, flushed). */
export function createHandoffFiles({ file, dir, warn = (...a) => console.warn(...a) }) {
  async function syncDir(path) {
    const handle = await open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  let dirReady = false;
  const recordPath = (id) => join(dir, `${id}.json`);
  return {
    readMain: () => readJsonSync(file, null),
    listRecords() {
      try {
        return readdirSync(dir);
      } catch (e) {
        if (e?.code !== "ENOENT") warn(`[handoff] couldn't list ${dir}:`, e?.message ?? e);
        return [];
      }
    },
    readRecord: (name) => readFileSync(join(dir, name), "utf-8"),
    writeMain: (data) => writeJsonAtomic(file, data),
    async writeRecord(id, data) {
      if (!dirReady) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await syncDir(dirname(dir)); // the new folder's own entry
        dirReady = true;
      }
      await writeJsonAtomic(recordPath(id), data, { mode: 0o600, flush: true });
    },
    syncRecords: () => syncDir(dir),
    async removeRecord(id) {
      try {
        await unlink(recordPath(id));
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
      }
    },
  };
}

/**
 * `load()` and `snapshot(state)` are synchronous; `write(snapshot)` resolves once the main file has landed, then files
 * in the background (`idle()` resolves when that is done).
 */
export function createHandoffStore({ files, warn = (...a) => console.warn(...a) }) {
  const filed = new Map(); // id -> fingerprint: its file is flushed and holds exactly this
  const onDisk = new Set(); // ids with a record file of ours
  const carried = new Map(); // id -> number of the last snapshot that carried it whole
  const queue = new Map(); // id -> the latest landed bytes still to be filed (one per record, so saves never pile up)
  let live = null; // the record ids of the last landed save
  let landed = 0;
  let count = 0;
  let filing = null;
  let warned = false;

  const warnOnce = (what, e) => {
    if (!warned) warn(`[handoff] ${what}; the record stays in handoffs.json and is tried again after a later save:`, e?.message ?? e);
    warned = true;
  };

  function load() {
    const fromFiles = {};
    for (const name of files.listRecords()) {
      const id = name.endsWith(".json") ? name.slice(0, -".json".length) : "";
      if (!SAFE_ID.test(id)) continue;
      try {
        const rec = JSON.parse(files.readRecord(name));
        if (!isObj(rec) || rec.id !== id) throw new Error("not this record");
        fromFiles[id] = rec;
        onDisk.add(id);
      } catch (e) {
        warn(`[handoff] skipped the record file ${name} (left as it is):`, e?.message ?? e);
      }
    }
    const main = files.readMain();
    const inMain = isObj(main?.records) ? main.records : {};
    if (main === null && onDisk.size === 0) return null;
    for (const [id, rec] of Object.entries(fromFiles)) if (!Object.hasOwn(inMain, id)) filed.set(id, fingerprint(rec));
    // in the order they were made, as they were when every record sat in one file
    const records = Object.fromEntries(Object.entries({ ...fromFiles, ...inMain }).sort(([, a], [, b]) => (a?.createdAt ?? 0) - (b?.createdAt ?? 0)));
    return { ...(isObj(main) ? main : {}), records };
  }

  /** The state without the records whose file is current, as one compact string. */
  function snapshot(state) {
    const n = ++count;
    const { records, ...rest } = state;
    const parts = [];
    const toFile = [];
    for (const [id, rec] of Object.entries(records)) {
      const done = finished(rec, state.continuations);
      const was = filed.get(id);
      if (done && was && matches(was, rec)) continue;
      filed.delete(id); // forgotten before its file is replaced
      carried.set(id, n);
      const json = JSON.stringify(rec);
      parts.push(`${JSON.stringify(id)}:${json}`);
      if (done && SAFE_ID.test(id)) toFile.push({ id, json, print: fingerprint(rec), n });
    }
    const head = JSON.stringify(rest);
    const main = `${head.slice(0, -1)}${head === "{}" ? "" : ","}"records":{${parts.join(",")}}}`;
    return { main, toFile, ids: new Set(Object.keys(records)) };
  }

  async function write(snap) {
    await files.writeMain(snap.main);
    live = snap.ids;
    landed++;
    for (const item of snap.toFile) queue.set(item.id, item);
    filing ??= fileLanded();
  }

  /** File what has landed, then delete the files of records the landed state no longer has. Never rejects. */
  async function fileLanded() {
    await null; // so that `filing` is set before this can clear it
    let seen;
    do {
      seen = landed;
      const batch = [...queue.values()];
      queue.clear();
      const written = [];
      for (const item of batch) {
        try {
          await files.writeRecord(item.id, item.json);
          onDisk.add(item.id);
          written.push(item);
        } catch (e) {
          warnOnce(`couldn't write the record file of ${item.id}`, e);
        }
      }
      if (written.length > 0) {
        try {
          await files.syncRecords();
          // not when a newer save has carried it meanwhile: its own bytes are filed once that one has landed
          for (const item of written) if (carried.get(item.id) === item.n) filed.set(item.id, item.print);
          if (written.length === batch.length) warned = false;
        } catch (e) {
          warnOnce("couldn't flush the record folder", e);
        }
      }
      for (const id of onDisk) {
        if (live.has(id)) continue;
        filed.delete(id);
        try {
          await files.removeRecord(id);
          onDisk.delete(id);
          carried.delete(id);
        } catch (e) {
          warn(`[handoff] couldn't delete the record file of the pruned ${id}:`, e?.message ?? e);
        }
      }
    } while (seen !== landed);
    filing = null; // in the same turn as the check: a save that lands next starts a new pass
  }

  return { load, snapshot, write, idle: async () => void (await filing) };
}
