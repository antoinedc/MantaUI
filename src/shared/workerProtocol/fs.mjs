// The injected fs interface for the journal, and two implementations.
//
//   mkdir(dir)                  create dir (recursive)
//   open(path, flags)           flags "a" (append, create) | "w" (truncate, create) → handle
//   append(handle, string)      write at the end
//   fsync(handle)               data durable when this resolves
//   close(handle)
//   readdir(dir) → string[]     names only
//   readFile(path) → string     utf8
//   unlink(path), rename(from, to)
//   stat(path) → { size }       throws ENOENT if missing
//   syncDir(dir)                make creates/renames/unlinks in dir durable
//
// Missing paths throw an Error whose `code` is "ENOENT" in both implementations.

import fsp from "node:fs/promises";

export function nodeFs() {
  return {
    async mkdir(dir) {
      await fsp.mkdir(dir, { recursive: true });
    },
    async open(path, flags = "a") {
      return fsp.open(path, flags);
    },
    async append(handle, data) {
      await handle.appendFile(data, "utf8");
    },
    async fsync(handle) {
      await handle.sync();
    },
    async close(handle) {
      await handle.close();
    },
    async readdir(dir) {
      return fsp.readdir(dir);
    },
    async readFile(path) {
      return fsp.readFile(path, "utf8");
    },
    async unlink(path) {
      await fsp.unlink(path);
    },
    async rename(from, to) {
      await fsp.rename(from, to);
    },
    async stat(path) {
      const s = await fsp.stat(path);
      return { size: s.size };
    },
    async syncDir(dir) {
      const h = await fsp.open(dir, "r");
      try {
        await h.sync();
      } finally {
        await h.close();
      }
    },
  };
}

export class CrashError extends Error {
  constructor() {
    super("memFs: simulated crash");
    this.name = "CrashError";
  }
}

function enoent(path) {
  const e = new Error(`ENOENT: no such file or directory, '${path}'`);
  e.code = "ENOENT";
  return e;
}

/**
 * In-memory fs with a durability model: bytes are visible after `append` but only
 * survive a crash once `fsync` ran on that file. Create/rename/unlink are treated as
 * durable immediately (the journal's syncDir calls are no-ops here).
 *
 * `crashAfterWrites: n` — the n-th `append` succeeds, then every later operation throws
 * CrashError (the process "died" between write and fsync) until `restart()`.
 * `crash()` does the same on demand. `restart()` drops every un-fsynced byte;
 * `tearBytes: k` keeps the first k un-fsynced bytes of each file instead, to simulate a torn tail.
 */
export function memFs({ crashAfterWrites, tearBytes = 0 } = {}) {
  /** @type {Map<string,{buf:string,durable:string}>} */
  const files = new Map();
  const dirs = new Set();
  const handles = new Map();
  let nextHandle = 1;
  let writes = 0;
  let armed = crashAfterWrites ?? null;
  let crashed = false;

  const guard = () => {
    if (crashed) throw new CrashError();
  };
  const file = (path) => {
    const f = files.get(path);
    if (!f) throw enoent(path);
    return f;
  };

  return {
    async mkdir(dir) {
      guard();
      dirs.add(dir);
    },
    async open(path, flags = "a") {
      guard();
      const f = files.get(path);
      if (!f) files.set(path, { buf: "", durable: "" });
      else if (flags === "w") f.buf = "";
      const h = nextHandle++;
      handles.set(h, path);
      return h;
    },
    async append(handle, data) {
      guard();
      const path = handles.get(handle);
      if (path === undefined) throw new Error("memFs: bad handle");
      file(path).buf += data;
      writes++;
      if (armed !== null && writes >= armed) crashed = true;
    },
    async fsync(handle) {
      guard();
      const path = handles.get(handle);
      if (path === undefined) throw new Error("memFs: bad handle");
      const f = file(path);
      f.durable = f.buf;
    },
    async close(handle) {
      guard();
      handles.delete(handle);
    },
    async readdir(dir) {
      guard();
      if (!dirs.has(dir)) throw enoent(dir);
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const out = [];
      for (const p of files.keys()) if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) out.push(p.slice(prefix.length));
      return out.sort();
    },
    async readFile(path) {
      guard();
      return file(path).buf;
    },
    async unlink(path) {
      guard();
      file(path);
      files.delete(path);
    },
    async rename(from, to) {
      guard();
      const f = file(from);
      files.delete(from);
      files.set(to, f);
    },
    async stat(path) {
      guard();
      return { size: Buffer.byteLength(file(path).buf) };
    },
    async syncDir() {
      guard();
    },

    // --- test controls (not part of the injected interface) ---
    /** Die now: every later operation throws until restart(). */
    crash() {
      crashed = true;
    },
    /** Crash after `n` more appends. */
    armCrash(n) {
      armed = writes + n;
    },
    /** Come back up: un-fsynced data is gone (apart from `tearBytes`). */
    restart() {
      crashed = false;
      armed = null;
      handles.clear();
      for (const f of files.values()) {
        const tail = f.buf.startsWith(f.durable) ? f.buf.slice(f.durable.length, f.durable.length + tearBytes) : "";
        f.buf = f.durable + tail;
        f.durable = f.buf;
      }
    },
    /** Raw read for assertions, ignoring crash state. */
    peek(path) {
      return files.get(path)?.buf;
    },
    list(dir) {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      return [...files.keys()].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)).sort();
    },
  };
}
