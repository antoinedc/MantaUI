import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, statSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { rebuildAndCheck, countRows } from "./historyShrinkRebuild.mjs";

const SCRIPT = fileURLToPath(new URL("./historyShrinkRebuild.mjs", import.meta.url));

// A V2-shaped history file (session_v2 + session_message), half of it deleted so a quarter-plus of the file is free pages.
function makeHistory(dir, { sessions = 40, perSession = 20, removeEveryOther = true } = {}) {
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
    CREATE TABLE no_rowid_pk (a TEXT NOT NULL, b INTEGER);`);
  const addSession = db.prepare("INSERT INTO session_v2 VALUES (?, ?)");
  const addMessage = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)");
  for (let s = 0; s < sessions; s++) {
    addSession.run(`ses_${s}`, `conversation ${s}`);
    for (let m = 0; m < perSession; m++) addMessage.run(`msg_${s}_${m}`, `ses_${s}`, m, `{"text":"${"x".repeat(3000)}"}`);
  }
  db.prepare("INSERT INTO no_rowid_pk VALUES ('a', 1), ('b', 2)").run();
  if (removeEveryOther) {
    db.exec("DELETE FROM session_message WHERE CAST(substr(session_id, 5) AS INTEGER) % 2 = 0");
    db.exec("DELETE FROM session_v2 WHERE CAST(substr(id, 5) AS INTEGER) % 2 = 0");
  }
  db.close(); // the last connection closing checkpoints and removes the WAL, as a stopped opencode does
  return path;
}

test("the rebuilt file is smaller, has every table's rows, and the source is left byte-identical and without side files", () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-rebuild-"));
  try {
    const src = makeHistory(dir);
    const before = statSync(src);
    const dest = join(dir, "opencode.db.shrink-new");
    const r = rebuildAndCheck({ src, dest, sqlite: { DatabaseSync } });
    assert.equal(r.ok, true);
    assert.equal(r.tables.session_message, 400);
    assert.equal(r.tables.session_v2, 20);
    assert.equal(r.tables.no_rowid_pk, 2);
    assert.ok(r.destBytes < r.srcBytes * 0.7, `expected a clear shrink, got ${r.destBytes} of ${r.srcBytes}`);
    assert.equal(statSync(dest).size, r.destBytes);
    // the original: same size and mtime, and nothing was created beside it (a plain read-only open would leave -shm and -wal)
    assert.equal(statSync(src).size, before.size);
    assert.equal(statSync(src).mtimeMs, before.mtimeMs);
    assert.deepEqual(readdirSync(dir).sort(), ["opencode.db", "opencode.db.shrink-new"]);
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      assert.deepEqual(countRows(copy), r.tables);
    } finally {
      copy.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a path with characters special to a URL is read as the file it is", () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink rebuild #?%-"));
  try {
    const src = makeHistory(dir, { sessions: 4, perSession: 3 });
    const r = rebuildAndCheck({ src, dest: join(dir, "new.db"), sqlite: { DatabaseSync } });
    assert.equal(r.tables.session_message, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("privacy: the rebuild child writes the new file readable by its owner only, from its first byte (not at the swap)", () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-rebuild-"));
  try {
    const src = makeHistory(dir, { sessions: 4, perSession: 3 });
    const dest = join(dir, "new.db");
    // umask 022 is what makes a plain file 0644; the child must not depend on its parent's umask
    const r = spawnSync("sh", ["-c", `umask 022; exec "$0" "$@"`, process.execPath, SCRIPT, src, dest], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(statSync(dest).mode & 0o077, 0, "no group or other access");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a row count that differs after the rebuild fails the check", () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-rebuild-"));
  try {
    const src = makeHistory(dir, { sessions: 4, perSession: 3 });
    // a sqlite whose VACUUM INTO silently drops a row of the copy
    const lossy = {
      DatabaseSync: class extends DatabaseSync {
        prepare(sql) {
          const stmt = super.prepare(sql);
          if (!sql.startsWith("VACUUM INTO")) return stmt;
          return {
            run: (dest) => {
              stmt.run(dest);
              const copy = new DatabaseSync(dest);
              copy.exec("DELETE FROM session_message WHERE id = 'msg_1_0'");
              copy.close();
            },
          };
        }
      },
    };
    assert.throws(() => rebuildAndCheck({ src, dest: join(dir, "new.db"), sqlite: lossy }), /row count of session_message differs: 6 before, 5 after/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new file whose integrity check does not say ok fails the check", () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-rebuild-"));
  try {
    const src = makeHistory(dir, { sessions: 4, perSession: 3 });
    // a sqlite whose integrity check on the new file reports damage (the counts alone would not notice an index that lost an entry)
    const damaged = {
      DatabaseSync: class extends DatabaseSync {
        prepare(sql) {
          if (sql === "PRAGMA integrity_check") return { all: () => [{ integrity_check: "row 3 missing from index session_message_session_seq_idx" }] };
          return super.prepare(sql);
        }
      },
    };
    assert.throws(
      () => rebuildAndCheck({ src, dest: join(dir, "new.db"), sqlite: damaged }),
      /integrity check of the new file failed: row 3 missing from index/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an existing destination is refused and left alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-rebuild-"));
  try {
    const src = makeHistory(dir, { sessions: 2, perSession: 2 });
    const dest = join(dir, "new.db");
    writeFileSync(dest, "precious");
    assert.throws(() => rebuildAndCheck({ src, dest, sqlite: { DatabaseSync } }), /already exists/);
    assert.equal(existsSync(dest), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("as a child process it prints one JSON line and exits 0; on failure ok:false and exit 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "shrink-rebuild-"));
  try {
    const src = makeHistory(dir, { sessions: 4, perSession: 3 });
    const ok = spawnSync(process.execPath, [SCRIPT, src, join(dir, "new.db")], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    const line = JSON.parse(ok.stdout.trim());
    assert.equal(line.ok, true);
    assert.equal(line.tables.session_message, 6);
    const bad = spawnSync(process.execPath, [SCRIPT, join(dir, "missing.db"), join(dir, "other.db")], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stdout.trim()).ok, false);
    assert.equal(existsSync(join(dir, "other.db")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
