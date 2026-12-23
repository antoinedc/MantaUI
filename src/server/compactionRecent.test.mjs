import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fillCompactionRecent } from "./compactionRecent.mjs";
import { createFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";

test("a compaction record without `recent` gets an empty one; other records are left as they were", async () => {
  const { dbPath: path, close } = await createFixtureDb({ sessions: [{ id: "ses_a" }, { id: "ses_b" }, { id: "ses_c" }] });
  try {
    const db = new DatabaseSync(path);
    const insert = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, 1, 1, ?)");
    insert.run("msg_new", "ses_a", "compaction", 1, '{"status":"completed","summary":"s"}');
    insert.run("msg_old", "ses_a", "compaction", 2, '{"status":"completed","summary":"s","recent":"kept"}');
    insert.run("msg_user", "ses_a", "user", 3, '{"text":"hi"}');
    insert.run("msg_failed", "ses_b", "compaction", 4, '{"status":"failed","error":"x"}');
    insert.run("msg_last", "ses_c", "compaction", 5, '{"status":"completed","summary":"t"}');
    assert.equal(fillCompactionRecent(path), 2);
    assert.equal(fillCompactionRecent(path), 0);
    const rows = db.prepare("SELECT data FROM session_message ORDER BY seq").all().map((r) => JSON.parse(r.data));
    db.close();
    assert.deepEqual(rows, [{ status: "completed", summary: "s", recent: "" }, { status: "completed", summary: "s", recent: "kept" }, { text: "hi" }, { status: "failed", error: "x" }, { status: "completed", summary: "t", recent: "" }]);
  } finally {
    close();
  }
});

test("no history file, or a V1 one: nothing to do, and no file is created", () => {
  const dir = mkdtempSync(join(tmpdir(), "compaction-recent-"));
  try {
    assert.equal(fillCompactionRecent(join(dir, "missing.db")), 0);
    const v1 = join(dir, "v1.db");
    new DatabaseSync(v1).close();
    assert.equal(fillCompactionRecent(v1), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
