import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";
import {
  PROMPT_ORIGINS,
  PROMPT_ORIGIN_RETENTION_MS,
  createPromptOrigins,
  defaultPromptOriginsPath,
  normalizeOrigin,
} from "./promptOrigins.mjs";

let sqlite = null;
try {
  sqlite = await import("node:sqlite");
} catch {
  sqlite = null;
}
const hasSqlite = sqlite != null;

const DAY = 24 * 60 * 60 * 1000;

function withStore(fn, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-origins-"));
  let t = 1_700_000_000_000;
  const store = createPromptOrigins({ path: join(dir, "knowledge", "state.sqlite"), now: () => t, warn: () => {}, ...opts });
  const clock = { advance: (ms) => (t += ms), now: () => t };
  return Promise.resolve(fn(store, clock, dir)).finally(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

test("the default store file lives under the sandboxed Manta state home", () => {
  assert.equal(defaultPromptOriginsPath(), statePath("knowledge", "state.sqlite"));
});

test("origins are a closed set; anything else normalizes to unknown, never user", () => {
  assert.deepEqual([...PROMPT_ORIGINS], ["user", "schedule", "webhook", "peer", "job", "routine", "plugin", "tracker", "background-ask", "unknown"]);
  for (const o of PROMPT_ORIGINS) assert.equal(normalizeOrigin(o), o);
  for (const bad of [undefined, null, "", "USER", "human", "user ", 7, {}]) assert.equal(normalizeOrigin(bad), "unknown");
});

test("record/get round-trips; only a recorded user origin is user-authored", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((s) => {
    assert.equal(s.record({ messageID: "msg_u", sessionID: "ses_a", origin: "user" }), true);
    assert.equal(s.record({ messageID: "msg_s", sessionID: "ses_a", origin: "schedule" }), true);
    assert.equal(s.get("msg_u"), "user");
    assert.equal(s.get("msg_s"), "schedule");
    assert.equal(s.isUserAuthored("msg_u"), true);
    assert.equal(s.isUserAuthored("msg_s"), false);
  });
});

test("fail closed: no record, an omitted or invalid origin, and a store failure are all not user-authored", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((s) => {
    assert.equal(s.get("msg_none"), null);
    assert.equal(s.isUserAuthored("msg_none"), false);
    s.record({ messageID: "msg_d", sessionID: "ses_a" });
    s.record({ messageID: "msg_bad", sessionID: "ses_a", origin: "human" });
    assert.equal(s.get("msg_d"), "unknown", "the default origin is unknown");
    assert.equal(s.get("msg_bad"), "unknown");
    assert.equal(s.isUserAuthored("msg_d"), false);
    assert.equal(s.isUserAuthored(undefined), false);
    assert.equal(s.record({ messageID: "", sessionID: "ses_a", origin: "user" }), false);
    assert.equal(s.record({ messageID: "msg_x", origin: "user" }), false, "a session id is required");
  });
  // node:sqlite unavailable → inert, never throws
  const inert = createPromptOrigins({ sqliteModule: null, warn: () => {} });
  assert.equal(inert.available, false);
  assert.equal(inert.record({ messageID: "m", sessionID: "s", origin: "user" }), false);
  assert.equal(inert.isUserAuthored("m"), false);
  assert.equal(inert.prune(), 0);
  // an unopenable file → inert too
  const warnings = [];
  const dir = mkdtempSync(join(tmpdir(), "manta-origins-bad-"));
  writeFileSync(join(dir, "a-file"), "x");
  const broken = createPromptOrigins({ path: join(dir, "a-file", "state.sqlite"), warn: (...a) => warnings.push(a.join(" ")) });
  assert.equal(broken.record({ messageID: "m", sessionID: "s", origin: "user" }), false);
  assert.equal(broken.isUserAuthored("m"), false);
  if (hasSqlite) assert.equal(warnings.length, 1, "one warning, not one per call");
  rmSync(dir, { recursive: true, force: true });
});

test("the first record wins: a re-posted message id can neither upgrade nor downgrade its origin", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((s) => {
    assert.equal(s.record({ messageID: "msg_1", sessionID: "ses_a", origin: "plugin" }), true);
    assert.equal(s.record({ messageID: "msg_1", sessionID: "ses_a", origin: "user" }), false);
    assert.equal(s.get("msg_1"), "plugin");
    assert.equal(s.record({ messageID: "msg_2", sessionID: "ses_a", origin: "user" }), true);
    assert.equal(s.record({ messageID: "msg_2", sessionID: "ses_a", origin: "job" }), false);
    assert.equal(s.isUserAuthored("msg_2"), true);
  });
});

test("rows are kept 90 days; prune removes only older ones", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  assert.equal(PROMPT_ORIGIN_RETENTION_MS, 90 * DAY);
  await withStore((s, clock) => {
    s.record({ messageID: "old", sessionID: "ses_a", origin: "user" });
    clock.advance(60 * DAY);
    s.record({ messageID: "mid", sessionID: "ses_a", origin: "user" });
    clock.advance(29 * DAY); // old is 89 days: still kept
    assert.equal(s.prune(), 0);
    assert.equal(s.isUserAuthored("old"), true);
    clock.advance(2 * DAY); // old is 91 days, mid is 31
    assert.equal(s.prune(), 1);
    assert.equal(s.get("old"), null);
    assert.equal(s.isUserAuthored("old"), false, "an expired record reads as not user-authored");
    assert.equal(s.get("mid"), "user");
    assert.equal(s.prune(), 0);
  });
});

test("recording also prunes on its own once a day, so the table never needs a separate timer", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((s, clock) => {
    s.record({ messageID: "old", sessionID: "ses_a", origin: "user" });
    clock.advance(91 * DAY);
    s.record({ messageID: "new", sessionID: "ses_a", origin: "user" });
    assert.equal(s.get("old"), null);
    assert.equal(s.get("new"), "user");
  });
});

test("a second connection to the same file sees the records (shared knowledge state.sqlite, WAL)", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((a, _clock, dir) => {
    a.record({ messageID: "msg_1", sessionID: "ses_a", origin: "user" });
    const b = createPromptOrigins({ path: join(dir, "knowledge", "state.sqlite"), warn: () => {} });
    try {
      assert.equal(b.isUserAuthored("msg_1"), true);
    } finally {
      b.close();
    }
  });
});

test("getRecord returns the origin AND the session it was recorded for", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await withStore((store) => {
    store.record({ messageID: "msg_1", sessionID: "ses_a", origin: "user" });
    assert.deepEqual(store.getRecord("msg_1"), { origin: "user", sessionID: "ses_a", sourceRef: null });
    assert.equal(store.getRecord("msg_none"), null);
  });
});

test("userSessions: the sessions with a user-typed prompt and when the record begins; scripts, jobs and routines don't count", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((s, clock) => {
    s.record({ messageID: "m1", sessionID: "ses_script", origin: "unknown" });
    clock.advance(DAY);
    s.record({ messageID: "m2", sessionID: "ses_job", origin: "job" });
    s.record({ messageID: "m3", sessionID: "ses_mine", origin: "user" });
    s.record({ messageID: "m4", sessionID: "ses_mine", origin: "user" });
    s.record({ messageID: "m5", sessionID: "ses_mixed", origin: "schedule" });
    s.record({ messageID: "m6", sessionID: "ses_mixed", origin: "user" });
    const r = s.userSessions();
    assert.deepEqual([...r.sessions].sort(), ["ses_mine", "ses_mixed"]);
    assert.equal(r.since, 1_700_000_000_000, "the oldest row of any origin");
  });
});

test("userSessions throws when the store can't be used: no record is not 'nobody typed'", () => {
  const s = createPromptOrigins({ path: "/nonexistent/x.sqlite", sqliteModule: null, warn: () => {} });
  assert.throws(() => s.userSessions(), /isn't available/);
});

test("userSessions on a store with no rows is empty, with no start", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((s) => {
    const r = s.userSessions();
    assert.equal(r.sessions.size, 0);
    assert.equal(r.since, null);
  });
});

test("source_ref: every background sender's origin and its source reference are recorded; only a user origin is user-authored", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((s) => {
    const senders = [
      ["schedule", "job_1"],
      ["webhook", "hook_1"],
      ["plugin", "cap_1"],
      ["peer", "ses_sender"],
      ["routine", "rt_1"],
      ["tracker", "item_1"],
    ];
    senders.forEach(([origin, sourceRef], i) => assert.equal(s.record({ messageID: `msg_${i}`, sessionID: "ses_a", origin, sourceRef }), true));
    senders.forEach(([origin, sourceRef], i) => {
      assert.deepEqual(s.getRecord(`msg_${i}`), { origin, sessionID: "ses_a", sourceRef });
      assert.equal(s.isUserAuthored(`msg_${i}`), false, `${origin} is never evidence of a person`);
    });
    assert.equal(s.record({ messageID: "msg_user", sessionID: "ses_a", origin: "user" }), true);
    assert.deepEqual(s.getRecord("msg_user"), { origin: "user", sessionID: "ses_a", sourceRef: null }, "no reference when none was given");
    assert.equal(s.isUserAuthored("msg_user"), true);
    s.record({ messageID: "msg_long", sessionID: "ses_a", origin: "schedule", sourceRef: "x".repeat(500) });
    assert.equal(s.getRecord("msg_long").sourceRef.length, 200, "a reference is bounded");
    s.record({ messageID: "msg_bad", sessionID: "ses_a", origin: "schedule", sourceRef: 42 });
    assert.equal(s.getRecord("msg_bad").sourceRef, null, "a non-string reference is dropped");
  });
});

test("source_ref: the column is added to an existing file once, existing rows keep their origin and read a null reference", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  const dir = mkdtempSync(join(tmpdir(), "manta-origins-old-"));
  const path = join(dir, "state.sqlite");
  try {
    // a file written by the release before this column existed
    const old = new sqlite.DatabaseSync(path);
    old.exec("CREATE TABLE prompt_origin (message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, origin TEXT NOT NULL, at INTEGER NOT NULL)");
    old.prepare("INSERT INTO prompt_origin VALUES ('msg_old','ses_a','user',?)").run(1_700_000_000_000 - 1000);
    old.close();
    for (let start = 0; start < 3; start++) {
      const s = createPromptOrigins({ path, now: () => 1_700_000_000_000, warn: (...a) => assert.fail(`unexpected warning: ${a.join(" ")}`) });
      assert.deepEqual(s.getRecord("msg_old"), { origin: "user", sessionID: "ses_a", sourceRef: null });
      assert.equal(s.record({ messageID: `msg_new${start}`, sessionID: "ses_a", origin: "webhook", sourceRef: "hook_9" }), true);
      s.close();
    }
    const check = new sqlite.DatabaseSync(path);
    const cols = check.prepare("PRAGMA table_info(prompt_origin)").all().map((c) => c.name);
    assert.equal(cols.filter((c) => c === "source_ref").length, 1, "added exactly once across three starts");
    assert.equal(check.prepare("SELECT count(*) AS n FROM prompt_origin").get().n, 4);
    assert.equal(check.prepare("SELECT source_ref FROM prompt_origin WHERE message_id = 'msg_new2'").get().source_ref, "hook_9");
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
