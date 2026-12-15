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
  assert.deepEqual([...PROMPT_ORIGINS], ["user", "schedule", "webhook", "peer", "job", "routine", "plugin", "tracker", "settled", "unknown"]);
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

test("a record past 90 days is never answered, whether or not anything has pruned it (wire contract: no origin after 90 days)", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((s, clock) => {
    s.record({ messageID: "old", sessionID: "ses_a", origin: "schedule", sourceRef: "job1" });
    clock.advance(30 * DAY);
    s.record({ messageID: "kept", sessionID: "ses_a", origin: "schedule", sourceRef: "job2" });
    // the clock stops 60 days later: no write, no prune. "old" is 90 days to the millisecond (still valid), then one ms past it
    clock.advance(60 * DAY);
    assert.deepEqual(s.getRecord("old"), { origin: "schedule", sessionID: "ses_a", sourceRef: "job1" }, "exactly 90 days old is still inside retention");
    assert.equal(s.getRecords(["old", "kept"]).size, 2);
    clock.advance(1);
    assert.equal(s.getRecord("old"), null, "one millisecond past 90 days: no record");
    assert.equal(s.get("old"), null);
    assert.equal(s.isUserAuthored("old"), false);
    assert.deepEqual([...s.getRecords(["old", "kept"]).keys()], ["kept"], "the transcript's batch read drops the expired one and keeps the valid one");
    assert.deepEqual(s.getRecord("kept"), { origin: "schedule", sessionID: "ses_a", sourceRef: "job2" });
    assert.equal(s.get("kept"), "schedule");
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
  await withStore((a, clock, dir) => {
    a.record({ messageID: "msg_1", sessionID: "ses_a", origin: "user" });
    // the same (fake) clock: a record is only answered inside its 90 days, so a real clock would see this 2023-stamped row as expired
    const b = createPromptOrigins({ path: join(dir, "knowledge", "state.sqlite"), now: clock.now, warn: () => {} });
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

// ---- project-summary relevance (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5.2, §11, FR-004) ----

test("FR-004 busy: a recorded prompt keeps whether its session was running when it was sent (true / false / unknown)", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await withStore((s) => {
    s.record({ messageID: "m_busy", sessionID: "ses_a", origin: "user", busy: true });
    s.record({ messageID: "m_idle", sessionID: "ses_a", origin: "user", busy: false });
    s.record({ messageID: "m_unk", sessionID: "ses_a", origin: "user" });
    s.record({ messageID: "m_junk", sessionID: "ses_a", origin: "user", busy: "yes" });
    const byId = Object.fromEntries(s.activitySince(0).rows.map((r) => [r.messageID, r.busy]));
    assert.deepEqual(byId, { m_busy: true, m_idle: false, m_unk: null, m_junk: null });
  });
});

test("FR-004 an older store (no busy column) is upgraded in place: its rows read as unknown, new rows carry busy", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  const dir = mkdtempSync(join(tmpdir(), "manta-origins-old-"));
  const file = join(dir, "state.sqlite");
  try {
    const old = new sqlite.DatabaseSync(file);
    old.exec("CREATE TABLE prompt_origin (message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, origin TEXT NOT NULL, at INTEGER NOT NULL)");
    old.prepare("INSERT INTO prompt_origin VALUES (?, ?, ?, ?)").run("m_old", "ses_a", "user", 1_700_000_000_000);
    old.close();
    const s = createPromptOrigins({ path: file, now: () => 1_700_000_100_000, warn: () => {} });
    try {
      assert.equal(s.isUserAuthored("m_old"), true, "the old row is still read");
      s.record({ messageID: "m_new", sessionID: "ses_a", origin: "user", busy: true });
      const rows = s.activitySince(0).rows;
      assert.deepEqual(rows.map((r) => [r.messageID, r.busy]), [["m_new", true], ["m_old", null]]);
    } finally {
      s.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("§11 activitySince: the owner's and scheduled prompts since a time as rows, newest first; `first` is only a RECORDED start of the chat (fresh), never inferred from which row survives; the limit keeps the newest", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await withStore((s, clock) => {
    s.record({ messageID: "m1", sessionID: "ses_a", origin: "job" }); // ses_a started by an agent job
    clock.advance(1000);
    s.record({ messageID: "m2", sessionID: "ses_b", origin: "user", fresh: true }); // ses_b: the user's message that began the chat (the box saw the chat created)
    clock.advance(1000);
    s.record({ messageID: "m3", sessionID: "ses_a", origin: "user", busy: true }); // the user wrote into ses_a
    clock.advance(1000);
    s.record({ messageID: "m4", sessionID: "ses_b", origin: "schedule", fresh: true }); // a fresh flag on any other origin is ignored
    const { rows, stamps } = s.activitySince(0);
    assert.deepEqual(rows.map((r) => [r.messageID, r.origin, r.first]), [["m4", "schedule", false], ["m3", "user", false], ["m2", "user", true]]);
    assert.deepEqual(stamps.map((x) => x.sessionID), ["ses_a"], "the agent's prompt is only a time");
    assert.deepEqual(s.activitySince(clock.now() - 1500).rows.map((r) => r.messageID), ["m4", "m3"], "since: only newer rows");
    assert.deepEqual(s.activitySince(0, { eventLimit: 2 }).rows.map((r) => r.messageID), ["m4", "m3"], "the limit keeps the newest");
  });
});

test("a user row the box did not see begin its chat is never `first`: the only row that survived 90-day pruning of a resumed chat, and a row recorded without the evidence", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await withStore((s, clock) => {
    // a chat began and was written to, then went quiet for 91 days and was resumed: the old rows are pruned, the new message is the only survivor
    s.record({ messageID: "old1", sessionID: "ses_old", origin: "user", fresh: true });
    clock.advance(1000);
    s.record({ messageID: "old2", sessionID: "ses_old", origin: "user", busy: false });
    clock.advance(91 * DAY);
    s.record({ messageID: "resumed", sessionID: "ses_old", origin: "user", busy: false });
    s.prune();
    // a chat that began before the box recorded anything: its first recorded message is a message into an existing chat
    s.record({ messageID: "pre", sessionID: "ses_pre", origin: "user", busy: true });
    const rows = s.activitySince(0).rows;
    assert.deepEqual(rows.map((r) => r.messageID).sort(), ["pre", "resumed"], "old rows are gone");
    assert.deepEqual(rows.map((r) => [r.messageID, r.first, r.busy]).sort(), [["pre", false, true], ["resumed", false, false]]);
  });
});

test("a store file written before the `fresh` column existed keeps working: its rows read as not started here, new rows carry the evidence", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  const dir = mkdtempSync(join(tmpdir(), "manta-origins-fresh-"));
  try {
    const file = join(dir, "state.sqlite");
    const old = new sqlite.DatabaseSync(file);
    old.exec("CREATE TABLE prompt_origin (message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, origin TEXT NOT NULL, at INTEGER NOT NULL, source_ref TEXT, busy INTEGER)");
    old.prepare("INSERT INTO prompt_origin (message_id, session_id, origin, at, busy) VALUES (?, ?, ?, ?, ?)").run("m_old", "ses_a", "user", 1_700_000_000_000, 0);
    old.close();
    const s = createPromptOrigins({ path: file, now: () => 1_700_000_100_000, warn: () => {} });
    try {
      s.record({ messageID: "m_new", sessionID: "ses_b", origin: "user", fresh: true });
      assert.deepEqual(s.activitySince(0).rows.map((r) => [r.messageID, r.first]), [["m_new", true], ["m_old", false]]);
    } finally {
      s.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("§11 activitySince: an inert store (no node:sqlite) answers no rows and never throws", () => {
  const inert = createPromptOrigins({ sqliteModule: null, warn: () => {} });
  assert.deepEqual(inert.activitySince(0), { rows: [], stamps: [] });
});

// ---- review fix #4: the 14-day window holds per project, not box-wide ----
test("#4 a busy project's 3,000 prompts do not push a quiet project's older events (or its quiet-hour stamps) out of the 14-day window", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await withStore((s, clock) => {
    // the quiet project: a chat started 10 days ago, a message into it 6 days ago, an agent prompt 6 days ago
    clock.advance(0);
    const t0 = clock.now();
    clock.advance(4 * DAY);
    s.record({ messageID: "q1", sessionID: "ses_quiet", origin: "user", fresh: true });
    clock.advance(4 * DAY);
    s.record({ messageID: "q2", sessionID: "ses_quiet", origin: "user", busy: false });
    s.record({ messageID: "q3", sessionID: "ses_quiet", origin: "job" });
    clock.advance(2 * DAY);
    // the busy project: 3,000 agent prompts in the last 4 days across 40 sessions, plus the owner's own messages
    for (let i = 0; i < 3000; i++) {
      clock.advance(100_000);
      s.record({ messageID: `b${i}`, sessionID: `ses_busy_${i % 40}`, origin: i % 100 === 0 ? "user" : "job" });
    }
    const now = clock.now();
    const { rows, stamps } = s.activitySince(now - 14 * DAY);
    const ids = new Set(rows.map((r) => r.messageID));
    assert.ok(ids.has("q1") && ids.has("q2"), "the quiet project's owner events are all there");
    assert.equal(rows.find((r) => r.messageID === "q1").first, true);
    assert.equal(rows.find((r) => r.messageID === "q2").first, false);
    assert.ok(stamps.some((x) => x.sessionID === "ses_quiet"), "and its agent prompt's time");
    assert.equal(rows.filter((r) => r.sessionID.startsWith("ses_busy")).length, 30, "the busy project's owner events too");
    assert.ok(t0 < now);
  });
});

test("#4 events are the owner's and scheduled prompts (rows); every other origin is only a time (stamps) with its session; each has its own bound", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await withStore((s, clock) => {
    for (const [id, origin] of [["u", "user"], ["s", "schedule"], ["j", "job"], ["r", "routine"], ["p", "peer"], ["c", "cto"], ["x", "unknown"]]) {
      clock.advance(1000);
      s.record({ messageID: id, sessionID: `ses_${id}`, origin });
    }
    const { rows, stamps } = s.activitySince(0);
    assert.deepEqual(rows.map((r) => [r.messageID, r.origin]), [["s", "schedule"], ["u", "user"]]);
    assert.deepEqual(stamps.map((x) => x.sessionID).sort(), ["ses_c", "ses_j", "ses_p", "ses_r", "ses_x"]);
    assert.ok(stamps.every((x) => Number.isFinite(x.at) && Object.keys(x).sort().join() === "at,sessionID"), "a stamp is a time and a session, nothing else");
    // bounds: events are limited on their own, newest kept; so are stamps
    for (let i = 0; i < 30; i++) {
      clock.advance(1000);
      s.record({ messageID: `e${i}`, sessionID: "ses_e", origin: "user" });
      s.record({ messageID: `f${i}`, sessionID: `ses_f${i}`, origin: "job" });
    }
    const small = s.activitySince(0, { eventLimit: 10, stampLimit: 12 });
    assert.equal(small.rows.length, 10);
    assert.equal(small.rows[0].messageID, "e29");
    assert.equal(small.stamps.length, 12);
    assert.equal(small.stamps[0].at >= small.stamps[11].at, true, "newest first");
  });
});

test("#4 one session's flood of prompts is capped per session (the newest kept) so it cannot fill the stamp bound for everyone else", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await withStore((s, clock) => {
    clock.advance(1000);
    s.record({ messageID: "quiet", sessionID: "ses_quiet", origin: "job" });
    for (let i = 0; i < 700; i++) {
      clock.advance(10);
      s.record({ messageID: `n${i}`, sessionID: "ses_noisy", origin: "job" });
    }
    const { stamps } = s.activitySince(0, { perSession: 100, stampLimit: 150 });
    assert.equal(stamps.filter((x) => x.sessionID === "ses_noisy").length, 100);
    assert.equal(stamps.filter((x) => x.sessionID === "ses_quiet").length, 1, "the quiet session's one stamp is still there");
    const newest = Math.max(...stamps.filter((x) => x.sessionID === "ses_noisy").map((x) => x.at));
    assert.equal(newest, clock.now(), "the newest of the noisy session is kept");
  });
});

test("#4 the since time still bounds the read (older rows are not returned), and an inert store answers {rows: [], stamps: []}", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await withStore((s, clock) => {
    s.record({ messageID: "old", sessionID: "ses_a", origin: "user" });
    s.record({ messageID: "oldj", sessionID: "ses_a", origin: "job" });
    clock.advance(15 * DAY);
    s.record({ messageID: "new", sessionID: "ses_b", origin: "user" });
    const { rows, stamps } = s.activitySince(clock.now() - 14 * DAY);
    assert.deepEqual(rows.map((r) => r.messageID), ["new"]);
    assert.equal(stamps.length, 0);
  });
  assert.deepEqual(createPromptOrigins({ sqliteModule: null, warn: () => {} }).activitySince(0), { rows: [], stamps: [] });
});

test("getRecords: many ids in one call, a Map by id, unrecorded ids absent, more than one chunk, duplicates and junk ignored", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable on this runtime");
  await withStore((s) => {
    s.record({ messageID: "msg_s", sessionID: "ses_a", origin: "schedule", sourceRef: "job_1" });
    s.record({ messageID: "msg_u", sessionID: "ses_a", origin: "user" });
    for (let i = 0; i < 450; i++) s.record({ messageID: `msg_h${i}`, sessionID: "ses_a", origin: "webhook", sourceRef: `hook_${i}` });
    const ids = ["msg_s", "msg_u", "msg_none", "msg_s", "", null, 7, ...Array.from({ length: 450 }, (_, i) => `msg_h${i}`)];
    const got = s.getRecords(ids);
    assert.deepEqual(got.get("msg_s"), { origin: "schedule", sourceRef: "job_1" });
    assert.deepEqual(got.get("msg_u"), { origin: "user", sourceRef: null });
    assert.equal(got.has("msg_none"), false);
    assert.deepEqual(got.get("msg_h449"), { origin: "webhook", sourceRef: "hook_449" });
    assert.equal(got.size, 452, "one entry per recorded id, however many chunks it took");
    assert.equal(s.getRecords([]).size, 0);
    assert.equal(s.getRecords(undefined).size, 0);
  });
});

test("getRecords: a store that cannot open answers nothing instead of throwing", async () => {
  const s = createPromptOrigins({ sqliteModule: null, warn: () => {} });
  assert.equal(s.getRecords(["msg_a"]).size, 0);
});
