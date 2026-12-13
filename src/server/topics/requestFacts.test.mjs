import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { readRequestFacts, requestTitleOfChild, requestTitleOfMessage, sourceOfChild } from "./requestFacts.mjs";

const NOW = Date.UTC(2026, 11, 10);
const DAY = 24 * 3600_000;

/** A real request store file (the schema the box really has), filled with rows by hand. */
function seed() {
  const dir = mkdtempSync(join(tmpdir(), "topics-reqfacts-"));
  const path = join(dir, "state.sqlite");
  const store = createRequestStore({ path });
  store.available();
  store.close();
  const db = new DatabaseSync(path);
  db.exec("INSERT INTO enrollment VALUES ('enr1','ses_root','envie',1,0)");
  const req = db.prepare("INSERT INTO request (id,enrollment_id,project_slug,revision,record_revision,title,objective,source_span,source_session,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const span = (m) => JSON.stringify({ start: 0, end: 3, quote: "abc", userMessageId: m });
  req.run("req_a", "enr1", "envie", 2, 1, "Fix login", "o", span("msg_a"), "ses_chat", NOW - DAY, NOW);
  req.run("req_b", "enr1", "envie", 1, 1, "Ship it", "o", span("msg_b"), "ses_chat", NOW - 2 * DAY, NOW);
  req.run("req_old", "enr1", "envie", 1, 1, "Ancient", "o", span("msg_old"), "ses_chat", NOW - 200 * DAY, NOW);
  db.exec("INSERT INTO request_label (request_id, implicit, project, explicit) VALUES ('req_b', 0, 'ronda', 0)");
  const ev = db.prepare("INSERT INTO evidence (id,request_id,request_revision,attempt_id,source_key,input_hash,kind,recorded_at,data) VALUES (?,?,?,?,?,?,?,?,?)");
  ev.run("ev_1", "req_a", 1, null, "k1", "h", "code-version", 1, JSON.stringify({ payload: { commitSha: "abc123" } }));
  ev.run("ev_2", "req_b", 1, null, "k2", "h", "code-version", 1, JSON.stringify({ payload: { commitSha: "abc123" } }));
  ev.run("ev_3", "req_b", 1, null, "k3", "h", "report", 1, JSON.stringify({ summary: "x" }));
  ev.run("ev_4", "req_old", 1, null, "k4", "h", "report", 1, "{}");
  db.exec("INSERT INTO evidence_ref VALUES ('ev_3','ev_1')");
  db.exec("INSERT INTO operation (id,producer_key,input_hash,enrollment_id,request_id,source_span,intent,agent,status,child_session_id,job_id) VALUES ('op1','p1','h','enr1','req_a','{}','{}','dev','done','ses_child1','job_1')");
  db.exec("INSERT INTO operation (id,producer_key,input_hash,enrollment_id,request_id,source_span,intent,agent,status,child_session_id,job_id) VALUES ('op2','p2','h','enr1','req_b','{}','{}','dev','done','ses_child2','job_2')");
  db.exec("INSERT INTO attempt (id,operation_id,request_id,request_revision,session_id,agent,inputs,status,started_at) VALUES ('att1','op1','req_a',1,'ses_child1','dev','[\"ev_3\"]','done',1)");
  db.close();
  return { dir, path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("requests of the last 90 days come back with the facts that group them", () => {
  const s = seed();
  try {
    const r = readRequestFacts({ path: s.path, now: NOW });
    assert.equal(r.schemaVersion, 4);
    assert.deepEqual(r.requests.map((x) => x.id), ["req_b", "req_a"], "the old request is outside the window; oldest first");
    const [b, a] = r.requests;
    assert.deepEqual({ ...a }, { id: "req_a", revision: 2, title: "Fix login", sourceSession: "ses_chat", sourceMessageId: "msg_a", createdAt: NOW - DAY, project: "envie", commits: ["abc123"], evidence: ["ev_1"], refs: [], inputs: ["ev_3"], childSessions: ["ses_child1"] });
    assert.deepEqual([b.project, b.commits, b.evidence, b.refs, b.childSessions], ["ronda", ["abc123"], ["ev_2", "ev_3"], ["ev_1"], ["ses_child2"]], "the label's project wins; the reference points at another request's evidence");
  } finally {
    s.done();
  }
});

test("reading never writes: the file's bytes, its version and its revision are exactly as they were", () => {
  const s = seed();
  try {
    const before = readFileSync(s.path);
    const mtime = statSync(s.path).mtimeMs;
    readRequestFacts({ path: s.path, now: NOW });
    assert.ok(before.equals(readFileSync(s.path)));
    assert.equal(statSync(s.path).mtimeMs, mtime);
    const db = new DatabaseSync(s.path, { readOnly: true });
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 4);
    db.close();
  } finally {
    s.done();
  }
});

test("a box that never tracked requests has no file and no requests", () => {
  assert.deepEqual(readRequestFacts({ path: join(tmpdir(), "no-such-dir-topics", "state.sqlite") }), { requests: [], schemaVersion: null });
});

test("the message a child session's work ran for comes back WITH the session it was typed in (the request's own source session), null when nothing names it", () => {
  const s = seed();
  try {
    assert.deepEqual(sourceOfChild("ses_child1", { path: s.path }), { messageId: "msg_a", sessionId: "ses_chat", guessed: false }, "no label row: nothing says the message was a guess");
    // a request whose message sits in an earlier part of the hand-off chain: the session is that part, not the one the work was started from
    const db = new DatabaseSync(s.path);
    db.prepare("INSERT INTO request (id,enrollment_id,project_slug,revision,record_revision,title,objective,source_span,source_session,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run("req_e", "enr1", "envie", 1, 1, "Earlier part", "o", JSON.stringify({ start: 0, end: 3, quote: "abc", userMessageId: "msg_e" }), "ses_earlier_part", NOW, NOW);
    db.exec("INSERT INTO operation (id,producer_key,input_hash,enrollment_id,request_id,source_span,intent,agent,status,child_session_id,job_id) VALUES ('op3','p3','h','enr1','req_e','{}','{}','dev','done','ses_child3','job_3')");
    db.close();
    assert.deepEqual(sourceOfChild("ses_child3", { path: s.path }), { messageId: "msg_e", sessionId: "ses_earlier_part", guessed: false });
    assert.equal(sourceOfChild("ses_nobody", { path: s.path }), null);
    assert.equal(sourceOfChild("", { path: s.path }), null);
    assert.equal(sourceOfChild("ses_child1", { path: join(tmpdir(), "no-such-dir-topics", "state.sqlite") }), null);
  } finally {
    s.done();
  }
});

test("a request still implicit (made from \"the latest human message\" when the work launched) is a guessed pairing; one that a classification or a caller's source confirmed is not", () => {
  const s = seed();
  try {
    const db = new DatabaseSync(s.path);
    db.exec("INSERT INTO request_label (request_id, implicit, project, explicit) VALUES ('req_a', 1, NULL, 0)");
    db.close();
    assert.equal(sourceOfChild("ses_child1", { path: s.path }).guessed, true, "req_a is implicit");
    assert.equal(sourceOfChild("ses_child2", { path: s.path }).guessed, false, "req_b has a label row with implicit 0");
    const again = new DatabaseSync(s.path);
    again.exec("UPDATE request_label SET implicit = 0 WHERE request_id = 'req_a'");
    again.close();
    assert.equal(sourceOfChild("ses_child1", { path: s.path }).guessed, false, "a later classification adopts the request: no longer a guess");
  } finally {
    s.done();
  }
});

test("the title of the request a child session ran for comes from its operation or attempt; unknown sessions and a missing file give null", () => {
  const s = seed();
  try {
    assert.equal(requestTitleOfChild("ses_child1", { path: s.path }), "Fix login");
    assert.equal(requestTitleOfChild("ses_child2", { path: s.path }), "Ship it");
    assert.equal(requestTitleOfChild("ses_nobody", { path: s.path }), null);
    assert.equal(requestTitleOfChild("", { path: s.path }), null);
    assert.equal(requestTitleOfChild("ses_child1", { path: join(tmpdir(), "no-such-dir-topics", "state.sqlite") }), null);
  } finally {
    s.done();
  }
});

test("the title of the request whose source message is this message: matched on the message id alone, the earliest request wins, nothing found gives null", () => {
  const s = seed();
  try {
    assert.equal(requestTitleOfMessage("msg_a", { path: s.path }), "Fix login");
    assert.equal(requestTitleOfMessage("msg_b", { path: s.path }), "Ship it");
    // the same message started a second, later request whose source session is another session of the chain: the earliest still names it
    const db = new DatabaseSync(s.path);
    db.prepare("INSERT INTO request (id,enrollment_id,project_slug,revision,record_revision,title,objective,source_span,source_session,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run("req_c", "enr1", "envie", 1, 1, "A later one", "o", JSON.stringify({ start: 0, end: 3, quote: "abc", userMessageId: "msg_a" }), "ses_other_part", NOW, NOW);
    db.prepare("INSERT INTO request (id,enrollment_id,project_slug,revision,record_revision,title,objective,source_span,source_session,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run("req_d", "enr1", "envie", 1, 1, "Other session", "o", JSON.stringify({ start: 0, end: 3, quote: "abc", userMessageId: "msg_d" }), "ses_another_part", NOW, NOW);
    db.close();
    assert.equal(requestTitleOfMessage("msg_a", { path: s.path }), "Fix login");
    assert.equal(requestTitleOfMessage("msg_d", { path: s.path }), "Other session", "found although its source session is not the one the caller has");
    assert.equal(requestTitleOfMessage("msg_nobody", { path: s.path }), null);
    assert.equal(requestTitleOfMessage("", { path: s.path }), null);
    assert.equal(requestTitleOfMessage("msg_a", { path: join(tmpdir(), "no-such-dir-topics", "state.sqlite") }), null);
  } finally {
    s.done();
  }
});
