#!/usr/bin/env node
// Measures the history-file rebuild (src/server/historyShrink*.mjs) on a SYNTHETIC history file — never the box's own file, which holds
// private conversations and lives on a shared box. It builds a V2-shaped file of `--gb` gigabytes (message sizes like a real history: many
// small, some medium, a few large tool outputs), deletes every other conversation so about half the file is free pages (what retention
// leaves behind), then runs the real rebuild child (VACUUM INTO + integrity check + row counts) and prints one JSON line:
//   { fileBytes, freeFraction, inUseBytes, rebuildSeconds, inUseBytesPerSecond, peakExtraDiskBytes }
// Usage (on a throwaway VM, `~/.local/bin/fs-run.sh`):  node scripts/opencode-v2/shrink-measure.mjs --gb 6 --dir /work/out
// `inUseBytesPerSecond` is what REBUILD_BYTES_PER_SECOND in historyShrink.mjs is derived from (spec §7).

import { mkdirSync, rmSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { runRebuildChild } from "../../src/server/historyShrinkIo.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const targetBytes = Number(arg("gb", "2")) * 1e9;
const dir = arg("dir", "/tmp/shrink-measure");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const path = join(dir, "opencode.db");

const pool = randomBytes(8 * 1024 * 1024).toString("base64"); // text that does not compress, sliced at random offsets
const text = (n) => {
  const at = Math.floor(Math.random() * (pool.length - n));
  return pool.slice(at, at + n);
};
const sizeOfMessage = () => {
  const r = Math.random();
  if (r < 0.7) return 1_000 + Math.floor(Math.random() * 2_000);
  if (r < 0.95) return 10_000 + Math.floor(Math.random() * 20_000);
  return 100_000 + Math.floor(Math.random() * 200_000);
};

const db = new DatabaseSync(path);
db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF;
  CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL DEFAULT '/');
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT 'global', directory TEXT NOT NULL DEFAULT '/', title TEXT, time_created INTEGER NOT NULL DEFAULT 0, time_updated INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
  CREATE INDEX session_message_session_type_seq_idx ON session_message (session_id, type, seq);
  CREATE INDEX session_message_session_time_created_id_idx ON session_message (session_id, time_created, id);
  CREATE INDEX session_message_time_created_idx ON session_message (time_created);`);
const addSession = db.prepare("INSERT INTO session_v2 (id, title, time_created, time_updated) VALUES (?, ?, ?, ?)");
const addMessage = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)");
let written = 0;
let s = 0;
let sessions = 0;
while (written < targetBytes) {
  db.exec("BEGIN");
  for (let k = 0; k < 20 && written < targetBytes; k++, s++) {
    sessions++;
    addSession.run(`ses_${s}`, `conversation ${s}`, s, s);
    const n = 20 + Math.floor(Math.random() * 120);
    for (let m = 0; m < n; m++) {
      const body = text(sizeOfMessage());
      addMessage.run(`msg_${s}_${m}`, `ses_${s}`, m % 2 ? "assistant" : "user", m, s * 1000 + m, s * 1000 + m, JSON.stringify({ text: body }));
      written += body.length;
    }
  }
  db.exec("COMMIT");
}
db.exec("DELETE FROM session_message WHERE CAST(substr(session_id, 5) AS INTEGER) % 2 = 0");
db.exec("DELETE FROM session_v2 WHERE CAST(substr(id, 5) AS INTEGER) % 2 = 0");
const pageSize = Number(db.prepare("PRAGMA page_size").get().page_size);
const pages = Number(db.prepare("PRAGMA page_count").get().page_count);
const free = Number(db.prepare("PRAGMA freelist_count").get().freelist_count);
db.close(); // the last close checkpoints and removes the WAL, as a stopped opencode does

const fileBytes = statSync(path).size;
const inUseBytes = (pages - free) * pageSize;
const diskFree = () => {
  const f = statfsSync(dir);
  return Number(f.bavail) * Number(f.bsize);
};
const free0 = diskFree();
let minFree = free0;
const sampler = setInterval(() => (minFree = Math.min(minFree, diskFree())), 500);
const t0 = Date.now();
const result = await runRebuildChild({ src: path, dest: join(dir, "opencode.db.shrink-new"), timeoutMs: 6 * 3_600_000 });
const seconds = (Date.now() - t0) / 1000;
clearInterval(sampler);
console.log(
  JSON.stringify({
    sessions,
    fileBytes,
    freeFraction: free / pages,
    inUseBytes,
    destBytes: result.destBytes,
    rebuildSeconds: seconds,
    inUseBytesPerSecond: Math.round(inUseBytes / seconds),
    peakExtraDiskBytes: free0 - minFree,
  }),
);
rmSync(dir, { recursive: true, force: true });
