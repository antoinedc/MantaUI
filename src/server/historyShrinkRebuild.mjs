// historyShrinkRebuild.mjs — the heavy half of the one-time history-file shrink (historyShrink.mjs): rebuild the
// STOPPED history file into a new file with SQLite's `VACUUM INTO`, then check the new file against the original.
//
// It runs as its own child process (`node historyShrinkRebuild.mjs <src> <dest>`), never on manta-server's main thread:
// node:sqlite is synchronous, so a multi-minute VACUUM on the main thread would freeze every client, and only a
// process can be killed when the time budget runs out (a native sqlite call cannot be interrupted inside a thread).
//
// The source is opened READ-ONLY and IMMUTABLE (`file:…?immutable=1`): nothing is written next to it (a plain read-only
// open of a WAL-mode file leaves an `-shm` and an empty `-wal` behind) and its WAL is never read, which is only right
// because the caller stopped opencode first and confirmed the WAL is gone. The destination must not exist.
//
// Output: ONE JSON line on stdout, `{ok:true, srcBytes, destBytes, tables:{name:rows}, ms}` or `{ok:false, error}`.
// The error text is for the box log only; it is never shown to a client.

import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Every ordinary table of an open database, by name. */
function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => String(r.name));
}

const quote = (name) => `"${String(name).replaceAll('"', '""')}"`;

/** Row count of every ordinary table: { name: count }. */
export function countRows(db) {
  const out = {};
  for (const name of tableNames(db)) out[name] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quote(name)}`).get().n);
  return out;
}

/**
 * Rebuild `src` into the new file `dest`, then check it. Throws on any problem (the caller deletes `dest`).
 * @param {{ src: string, dest: string, sqlite: { DatabaseSync: Function }, now?: () => number }} a
 */
export function rebuildAndCheck({ src, dest, sqlite, now = () => Date.now() }) {
  const t0 = now();
  if (existsSync(dest)) throw new Error("the destination file already exists");
  const source = new sqlite.DatabaseSync(`${pathToFileURL(src).href}?immutable=1`, { readOnly: true });
  let srcCounts;
  try {
    srcCounts = countRows(source);
    // VACUUM INTO reads one consistent snapshot of the source and writes only the new file.
    source.prepare("VACUUM INTO ?").run(dest);
  } finally {
    source.close();
  }
  const copy = new sqlite.DatabaseSync(dest, { readOnly: true });
  let destCounts;
  try {
    const rows = copy.prepare("PRAGMA integrity_check").all();
    const verdict = rows.map((r) => String(r.integrity_check)).join("; ");
    if (verdict !== "ok") throw new Error(`integrity check of the new file failed: ${verdict.slice(0, 300)}`);
    destCounts = countRows(copy);
  } finally {
    copy.close();
  }
  const names = new Set([...Object.keys(srcCounts), ...Object.keys(destCounts)]);
  for (const name of names) {
    if (srcCounts[name] !== destCounts[name]) {
      throw new Error(`row count of ${name} differs: ${srcCounts[name] ?? "missing"} before, ${destCounts[name] ?? "missing"} after`);
    }
  }
  return { ok: true, srcBytes: statSync(src).size, destBytes: statSync(dest).size, tables: srcCounts, ms: now() - t0 };
}

async function main() {
  const [src, dest] = process.argv.slice(2);
  let result;
  try {
    process.umask(0o077); // the history is private: the new file must never be world-readable, not even while it is being built
    if (!src || !dest) throw new Error("usage: historyShrinkRebuild.mjs <src> <dest>");
    result = rebuildAndCheck({ src, dest, sqlite: await import("node:sqlite") });
  } catch (e) {
    result = { ok: false, error: String(e?.message ?? e) };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1; // not process.exit(): let stdout drain
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
