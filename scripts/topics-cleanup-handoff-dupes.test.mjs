import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeLive, NOW, HOUR, DAY } from "../src/server/topics/liveKit.mjs";
import { QUIET_AFTER_MS } from "../src/server/topics/status.mjs";
import { applyMoveJob, applyPlan, fingerprint, main, planCleanup, planMoveJob, readEvidence, sameContent, undoCleanup, whatIf } from "./topics-cleanup-handoff-dupes.mjs";

// "now" is five days after the clock of liveKit: topics made at NOW - x are old enough for the quiet window unless a test says otherwise
const TODAY = NOW + 5 * DAY;
const run = async (spec, fn) => {
  const w = makeLive({ now: TODAY, ...spec });
  try {
    await fn(w);
  } finally {
    w.close();
  }
};
/** The read-only facts outside the store, as plain maps. */
const evidence = ({ ops = {}, jobs = [], schedules = [] } = {}) => ({
  opOfJob: (id) => ops[id] ?? null,
  jobsOnItem: (item) => Object.entries(ops).filter(([, o]) => o.item === item).map(([id]) => id),
  job: (id) => jobs.find((j) => j.id === id) ?? null,
  schedule: (id) => schedules.find((s) => s.id === id) ?? null,
  close() {},
});
const op = (source, over = {}) => ({ requestId: "req_1", source, continueJob: null, item: null, ...over });
const plan = (w, ev, over = {}) => planCleanup({ store: w.store, live: w.live, evidence: ev, now: TODAY, ...over });
const decision = (p, id) => p.decisions.find((d) => d.topicId === id);

/** An older topic Manta made, holding one message of the founder's. */
const older = (w, id = "top_old", message = "m_old", at = NOW - 2 * DAY, sessionId = "ses_chat") => {
  w.live.createTopic({ id, project: "envie", threadKey: "ses_chat", title: "The older topic", createdBy: "manta", at });
  w.live.setRow({ sessionId, messageId: message, topicId: id, reason: "manta", at });
};
/** A topic the handoff floor made: its launch message, its jobs. */
const handoff = (w, id, { at = NOW - DAY, message = `m_${id}`, sessionId = "ses_chat", jobs = [], title = `Handoff ${id}` } = {}) => {
  w.live.createTopic({ id, project: "envie", threadKey: "ses_chat", title, createdBy: "handoff", at });
  if (message) w.live.setRow({ sessionId, messageId: message, topicId: id, reason: "handoff", at });
  jobs.forEach((j, i) => w.live.linkJob(j, id, at + i));
};
const rows = (w, sql, ...a) => w.store.query(sql, ...a);

test("a handoff whose jobs all name an older topic is merged into it: messages, jobs, schedule and hold move, the old id leads to the target", async () => {
  await run({}, async (w) => {
    older(w);
    handoff(w, "top_dup", { jobs: ["job_1", "job_2"] });
    w.live.linkSchedule("sch_1", "top_dup");
    w.live.addHold({ topicId: "top_dup", kind: "tracker", text: "waiting", sourceRef: "item_1" });
    handoff(w, "top_other", { jobs: ["job_3"] }); // an unrelated handoff with its own launch message: its work ended long ago, so it is closed, not merged
    const ev = evidence({ ops: { job_1: op("m_old"), job_2: op("m_old"), job_3: op("m_top_other") } });
    const p = plan(w, ev);
    assert.equal(decision(p, "top_dup").kind, "merge");
    assert.equal(decision(p, "top_dup").target, "top_old");
    assert.notEqual(decision(p, "top_other").kind, "merge");
    const r = await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_a", now: TODAY });
    assert.deepEqual(r.applied, { merged: 1, closed: 1 });
    assert.ok(!w.live.topic("top_dup"), "the duplicate is gone");
    assert.equal(w.live.row("ses_chat", "m_top_dup").topic_id, "top_old");
    assert.equal(w.live.jobTopic("job_1"), "top_old");
    assert.equal(w.live.jobTopic("job_2"), "top_old");
    assert.equal(w.live.scheduleTopic("sch_1"), "top_old");
    assert.equal(rows(w, "SELECT topic_id FROM topic_hold WHERE source_ref = 'item_1'")[0].topic_id, "top_old");
    assert.equal(w.live.follow("top_dup"), "top_old", "a send or a move that names the old id lands in the target");
    assert.equal(w.live.jobTopic("job_3"), "top_other", "an unrelated topic keeps its job");
    assert.equal(w.live.topic("top_other").doneKind, "quiet");
    assert.equal(w.live.topic("top_old").doneAt, null, "the target stays open");
    assert.ok(rows(w, "SELECT 1 FROM topic_resort_journal WHERE run_id = 'run_a' AND op = 'run'").length === 1);
  });
});

test("the continued job, the branch and the tracker item name a topic too; a chain of duplicates lands on its final target", async () => {
  await run({}, async (w) => {
    older(w);
    handoff(w, "top_a", { at: NOW - 30 * HOUR, jobs: ["job_a"] });
    handoff(w, "top_b", { at: NOW - 20 * HOUR, jobs: ["job_b"] });
    handoff(w, "top_c", { at: NOW - 10 * HOUR, jobs: ["job_c"] });
    // a is the older topic's request; b continues a's job; c is on the same item as b's job
    const ev = evidence({ ops: { job_a: op("m_old"), job_b: op("m_none", { continueJob: "job_a" }), job_c: op("m_none", { item: "#44" }) }, jobs: [] });
    ev.jobsOnItem = (item) => (item === "#44" ? ["job_b", "job_c"] : []);
    const p = plan(w, ev);
    assert.deepEqual(["top_a", "top_b", "top_c"].map((id) => decision(p, id).target), ["top_old", "top_old", "top_old"]);
    await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_chain", now: TODAY });
    assert.deepEqual(["job_a", "job_b", "job_c"].map((j) => w.live.jobTopic(j)), ["top_old", "top_old", "top_old"]);
    assert.equal(w.live.follow("top_c"), "top_old");
  });
});

test("the same message held by two sessions of the chain: the newer topic joins the older", async () => {
  await run({}, async (w) => {
    older(w, "top_old", "m_shared", NOW - 2 * DAY, "ses_chat");
    handoff(w, "top_copy", { message: "m_shared", sessionId: "ses_successor", jobs: ["job_1"] });
    const p = plan(w, evidence({ ops: { job_1: op("m_shared") } }));
    assert.equal(decision(p, "top_copy").target, "top_old");
    await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_copy", now: TODAY });
    assert.equal(w.live.row("ses_successor", "m_shared").topic_id, "top_old");
    assert.equal(w.live.row("ses_chat", "m_shared").topic_id, "top_old");
  });
});

test("a topic that legitimately holds its launch, or whose jobs disagree, is not merged", async () => {
  await run({}, async (w) => {
    older(w, "top_old", "m_old");
    older(w, "top_old2", "m_old2");
    handoff(w, "top_own", { jobs: ["job_own"] }); // its request names its own message
    handoff(w, "top_split", { jobs: ["job_x", "job_y"] }); // two jobs, two older topics
    handoff(w, "top_noop", { jobs: ["job_noop"] }); // no record in the request store
    const p = plan(w, evidence({ ops: { job_own: op("m_top_own"), job_x: op("m_old"), job_y: op("m_old2") } }));
    for (const id of ["top_own", "top_split", "top_noop"]) assert.notEqual(decision(p, id).kind, "merge", id);
    assert.ok(p.candidates.some((c) => c.topicId === "top_split" && /different topics/.test(c.reason)), "a split is listed as a candidate");
    assert.ok(!p.candidates.some((c) => c.topicId === "top_own"), "a topic that holds its own launch is not a candidate");
  });
});

test("a merge never goes into a newer topic or a closed one", async () => {
  await run({}, async (w) => {
    older(w, "top_closed", "m_closed");
    w.live.setDone({ id: "top_closed", at: NOW, kind: "done" });
    handoff(w, "top_a", { at: NOW - DAY, jobs: ["job_a"] });
    handoff(w, "top_newer", { at: NOW - 10 * DAY, message: "m_newer", jobs: ["job_n"] }); // older than the target would need
    const p = plan(w, evidence({ ops: { job_a: op("m_closed"), job_n: op("m_top_a") } }));
    assert.notEqual(decision(p, "top_a").kind, "merge");
    assert.match(p.candidates.find((c) => c.topicId === "top_a").reason, /closed/);
    assert.notEqual(decision(p, "top_newer").kind, "merge");
    assert.match(p.candidates.find((c) => c.topicId === "top_newer").reason, /not older/);
  });
});

test("a topic the founder or Manta acted on is left alone, whatever the evidence says", async () => {
  await run({}, async (w) => {
    older(w);
    for (const id of ["top_chip", "top_moved", "top_renamed", "top_card"]) handoff(w, id, { jobs: [`job_${id}`] });
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_chip", topicId: "top_chip", reason: "chip", at: NOW });
    w.live.journalMove({ sessionId: "ses_chat", messageId: "m_x", from: "top_moved", to: "top_old", prev: null, at: NOW });
    w.live.setTitle("top_renamed", "Named by Manta", "manta");
    w.live.addCard({ assistantMessageId: "a_1", sessionId: "ses_chat", topicId: "top_card" });
    const ops = Object.fromEntries(["top_chip", "top_moved", "top_renamed", "top_card"].map((id) => [`job_${id}`, op("m_old")]));
    const p = plan(w, evidence({ ops }));
    assert.deepEqual(
      ["top_chip", "top_moved", "top_renamed", "top_card"].map((id) => [decision(p, id).kind, decision(p, id).reason]),
      [["keep-touched", "sent into"], ["keep-touched", "moved"], ["keep-touched", "renamed"], ["keep-touched", "card"]],
    );
    const before = fingerprint(w.store.path);
    await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_touched", now: TODAY });
    assert.ok(sameContent(before, fingerprint(w.store.path)), "nothing changed");
  });
});

test("ended work that went quiet is closed the way the box closes it: kind quiet, no card, seen when old; recent or active work is kept", async () => {
  const jobs = [
    { id: "job_done", status: "done", finishedAt: NOW - 4 * DAY },
    { id: "job_run", status: "running" },
    { id: "job_failed", status: "failed", finishedAt: TODAY - HOUR },
    { id: "job_recent", status: "done", finishedAt: TODAY - HOUR },
  ];
  await run({}, async (w) => {
    handoff(w, "top_quiet", { at: NOW - 4 * DAY, jobs: ["job_done"] }); // its record is there and finished
    handoff(w, "top_gone", { at: NOW - 4 * DAY, jobs: ["job_pruned"] }); // its record was deleted after it finished
    handoff(w, "top_sched_gone", { at: NOW - 4 * DAY, message: null });
    w.live.linkSchedule("sch_gone", "top_sched_gone");
    handoff(w, "top_sched_live", { at: NOW - 4 * DAY, message: null });
    w.live.linkSchedule("sch_live", "top_sched_live");
    handoff(w, "top_running", { at: NOW - 4 * DAY, jobs: ["job_run"] });
    handoff(w, "top_hold", { at: NOW - 4 * DAY, message: null });
    w.live.addHold({ topicId: "top_hold", kind: "tracker", text: "waiting", sourceRef: "item_9" });
    handoff(w, "top_failed", { at: NOW - 4 * DAY, jobs: ["job_failed"] });
    handoff(w, "top_recent", { at: NOW - 4 * DAY, jobs: ["job_recent"] });
    const ev = evidence({ jobs, schedules: [{ id: "sch_live", recurring: true }] });
    const p = plan(w, ev);
    const kinds = Object.fromEntries(p.decisions.map((d) => [d.topicId, d.kind]));
    assert.deepEqual(kinds, {
      top_quiet: "close", top_gone: "close", top_sched_gone: "close", top_sched_live: "keep-active", top_running: "keep-active", top_hold: "keep-active", top_failed: "keep-active", top_recent: "keep-recent",
    });
    assert.equal(decision(p, "top_recent").lastActivity, TODAY - HOUR);
    const r = await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_close", now: TODAY });
    assert.deepEqual(r.applied, { merged: 0, closed: 3 });
    const done = rows(w, "SELECT id, done_at, done_kind, outcome_seen_at FROM topic WHERE done_at IS NOT NULL ORDER BY id");
    assert.deepEqual(done.map((d) => [d.id, d.done_kind]), [["top_gone", "quiet"], ["top_quiet", "quiet"], ["top_sched_gone", "quiet"]]);
    assert.equal(done.find((d) => d.id === "top_quiet").done_at, NOW - 4 * DAY, "closed as of its last activity");
    assert.ok(done.every((d) => d.outcome_seen_at === d.done_at), "gone quiet over two days ago: already seen");
    assert.deepEqual(rows(w, "SELECT 1 FROM topic_post"), [], "no card is queued");
  });
});

test("closing writes the same rows as the box's own setDone + saveOutcome + markSeen", async () => {
  const make = async (fn) => run({}, async (w) => {
    handoff(w, "top_q", { at: NOW - 4 * DAY, jobs: [] });
    w.live.saveNote("top_q", { asked: "the ask", whereItStood: "stood here" });
    return fn(w);
  });
  let viaScript;
  await make(async (w) => {
    const p = plan(w, evidence());
    await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_p", now: TODAY });
    viaScript = { topic: rows(w, "SELECT * FROM topic WHERE id = 'top_q'")[0], outcome: rows(w, "SELECT * FROM topic_outcome WHERE topic_id = 'top_q'")[0] };
  });
  await make(async (w) => {
    const at = rows(w, "SELECT created_at FROM topic WHERE id = 'top_q'")[0].created_at;
    w.live.saveOutcome({ id: "top_q", asked: "the ask", conclusion: "stood here", startedAt: at, endedAt: at, links: [], source: "box" });
    w.live.setDone({ id: "top_q", at, kind: "quiet" });
    w.live.markSeen("ses_chat", NaN, ["top_q"], at);
    const viaPrimitives = { topic: rows(w, "SELECT * FROM topic WHERE id = 'top_q'")[0], outcome: rows(w, "SELECT * FROM topic_outcome WHERE topic_id = 'top_q'")[0] };
    assert.deepEqual(viaScript, viaPrimitives);
  });
});

test("undo brings the store back exactly; a row somebody changed since is left and listed", async () => {
  await run({}, async (w) => {
    older(w);
    handoff(w, "top_dup", { jobs: ["job_1"] });
    w.live.linkSchedule("sch_1", "top_dup");
    handoff(w, "top_quiet", { at: NOW - 4 * DAY, message: null });
    handoff(w, "top_quiet2", { at: NOW - 4 * DAY, message: null });
    const before = fingerprint(w.store.path);
    const p = plan(w, evidence({ ops: { job_1: op("m_old") } }));
    await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_u", now: TODAY });
    assert.ok(!sameContent(before, fingerprint(w.store.path)));
    // the founder acts on a closed topic after the run: the undo must not override it
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_new", topicId: "top_quiet2", reason: "chip", at: TODAY });
    w.store.write((h) => h.run("UPDATE topic SET done_kind = 'done' WHERE id = 'top_quiet2'"));
    const r = undoCleanup({ store: w.store, runId: "run_u", now: TODAY });
    assert.equal(r.kept.length, 1);
    assert.equal(r.kept[0].tbl, "topic");
    assert.equal(rows(w, "SELECT done_kind FROM topic WHERE id = 'top_quiet2'")[0].done_kind, "done", "what the founder did stays");
    assert.equal(w.live.topic("top_dup")?.id, "top_dup", "the duplicate is back");
    assert.equal(w.live.jobTopic("job_1"), "top_dup");
    assert.equal(w.live.scheduleTopic("sch_1"), "top_dup");
    assert.equal(w.live.follow("top_dup"), "top_dup");
    assert.throws(() => undoCleanup({ store: w.store, runId: "run_u" }), /already undone/);
    assert.throws(() => undoCleanup({ store: w.store, runId: "run_nope" }), /no cleanup run/);
  });
  await run({}, async (w) => {
    older(w);
    handoff(w, "top_dup", { jobs: ["job_1"] });
    handoff(w, "top_quiet", { at: NOW - 4 * DAY, message: null });
    const before = fingerprint(w.store.path);
    await applyPlan({ store: w.store, live: w.live, plan: plan(w, evidence({ ops: { job_1: op("m_old") } })), runId: "run_v", now: TODAY });
    undoCleanup({ store: w.store, runId: "run_v", now: TODAY });
    assert.ok(sameContent(before, fingerprint(w.store.path)), "table counts and row checksums are the same as before the run");
  });
});

test("a dry run writes nothing; a plan gone stale is skipped, not forced; a second run finds nothing left", async () => {
  await run({}, async (w) => {
    older(w);
    handoff(w, "top_dup", { jobs: ["job_1"] });
    handoff(w, "top_quiet", { at: NOW - 4 * DAY, message: null });
    handoff(w, "top_late", { at: NOW - 4 * DAY, message: null });
    const before = fingerprint(w.store.path);
    const p = plan(w, evidence({ ops: { job_1: op("m_old") } }));
    assert.ok(sameContent(before, fingerprint(w.store.path)) && rows(w, "SELECT 1 FROM topic_resort_journal WHERE op = 'run'").length === 0, "planning wrote nothing");
    // between the plan and the apply: Manta names one topic, the other gets a new message
    w.live.setTitle("top_quiet", "Manta named it", "manta");
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_late", topicId: "top_late", reason: "handoff", at: TODAY - HOUR });
    const r = await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_s", now: TODAY });
    assert.deepEqual(r.applied, { merged: 1, closed: 0 });
    assert.deepEqual(r.skipped.map((s) => s.topicId).sort(), ["top_late", "top_quiet"]);
    assert.equal(rows(w, "SELECT done_at FROM topic WHERE id IN ('top_quiet','top_late') AND done_at IS NOT NULL").length, 0);
    const again = plan(w, evidence({ ops: { job_1: op("m_old") } }));
    assert.equal(again.decisions.filter((d) => d.kind === "merge").length, 0);
  });
});

test("a shorter quiet window closes more, and the report says how many", async () => {
  await run({}, async (w) => {
    handoff(w, "top_a", { at: TODAY - 30 * HOUR, message: null });
    handoff(w, "top_b", { at: TODAY - 10 * HOUR, message: null });
    const p = plan(w, evidence());
    assert.deepEqual(p.decisions.map((d) => d.kind).sort(), ["keep-recent", "keep-recent"]);
    assert.equal(p.quietMs, QUIET_AFTER_MS);
    assert.deepEqual(whatIf(p, [12, 24]), { 12: { envie: 1 }, 24: { envie: 1 } });
    assert.deepEqual(plan(w, evidence(), { quietMs: 24 * HOUR }).decisions.map((d) => d.kind).sort(), ["close", "keep-recent"]);
  });
});

test("the evidence reader refuses a missing file, and reads the request store's job, source, continued job and item", () => {
  const dir = mkdtempSync(join(tmpdir(), "cleanup-evidence-"));
  try {
    assert.throws(() => readEvidence({ requestsPath: join(dir, "none.sqlite"), jobsPath: join(dir, "j.json"), schedulePath: join(dir, "s.json") }), /request store is missing/);
    const rq = join(dir, "requests.sqlite");
    const db = new DatabaseSync(rq);
    db.exec("CREATE TABLE operation (id TEXT PRIMARY KEY, request_id TEXT, source_span TEXT, intent TEXT, job_id TEXT); CREATE TABLE request (id TEXT PRIMARY KEY, title TEXT)");
    db.prepare("INSERT INTO request VALUES (?,?)").run("req_9", "The request title");
    db.prepare("INSERT INTO operation VALUES (?,?,?,?,?)").run("op1", "req_9", JSON.stringify({ userMessageId: "msg_9" }), JSON.stringify({ intent: { input: { continueJob: "job_0", item: "#7", title: "The job title" } } }), "job_1");
    db.prepare("INSERT INTO operation VALUES (?,?,?,?,?)").run("op2", "req_9", JSON.stringify({ userMessageId: "msg_9" }), JSON.stringify({ intent: { input: { item: "#7" } } }), "job_2");
    db.close();
    writeFileSync(join(dir, "j.json"), JSON.stringify({ jobs: [{ id: "job_1", status: "done" }] }));
    writeFileSync(join(dir, "s.json"), JSON.stringify({ jobs: [{ id: "s1" }] }));
    const ev = readEvidence({ requestsPath: rq, jobsPath: join(dir, "j.json"), schedulePath: join(dir, "s.json") });
    assert.deepEqual(ev.opOfJob("job_1"), { requestId: "req_9", source: "msg_9", continueJob: "job_0", item: "#7", titles: ["The job title", "The request title"] });
    assert.equal(ev.opOfJob("job_none"), null);
    assert.deepEqual(ev.jobsOnItem("#7").sort(), ["job_1", "job_2"]);
    assert.equal(ev.job("job_1").status, "done");
    assert.equal(ev.schedule("s1").id, "s1");
    ev.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writing to the box's own store needs --live, and a store that is not there is an error", async () => {
  await assert.rejects(main(["--apply"], { log() {} }), /--live/);
  await assert.rejects(main(["--undo", "run_x"], { log() {} }), /--live/);
  await assert.rejects(main(["--store", join(tmpdir(), "no-such-topic-store.sqlite")], { log() {} }), /no topic store/);
  await assert.rejects(main(["--bogus"], { log() {} }), /unknown option/);
});

test("a topic that takes a merge and is itself quiet is merged into first, then closed with what it took over", async () => {
  await run({}, async (w) => {
    handoff(w, "top_t", { at: NOW - 3 * DAY, jobs: [] }); // the older handoff topic: ended, quiet
    handoff(w, "top_h", { at: NOW - DAY, jobs: ["job_1"] });
    const p = plan(w, evidence({ ops: { job_1: op("m_top_t") } }));
    assert.equal(decision(p, "top_h").target, "top_t");
    assert.equal(decision(p, "top_t").kind, "close");
    assert.equal(decision(p, "top_t").at, NOW - DAY + 0, "closed as of the newest thing it holds, the merged-in message");
    const r = await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_order", now: TODAY });
    assert.deepEqual(r.applied, { merged: 1, closed: 1 });
    assert.deepEqual(r.skipped, []);
    assert.equal(w.live.jobTopic("job_1"), "top_t");
    assert.equal(w.live.topic("top_t").doneKind, "quiet");
  });
});

test("--schedule-leftovers closes a topic a schedule made once its schedule is gone, whatever its age, and marks it seen", async () => {
  await run({}, async (w) => {
    handoff(w, "top_empty", { at: TODAY - HOUR, message: null, title: "retry 5 handoffs" });
    w.live.linkSchedule("sch_gone", "top_empty");
    handoff(w, "top_launch", { at: TODAY - HOUR, title: "retry 6 handoffs" }); // the launch message the floor guessed is not a message the founder sent in
    w.live.linkSchedule("sch_gone2", "top_launch");
    handoff(w, "top_job", { at: TODAY - 2 * HOUR, title: "retry 7 handoffs", jobs: ["job_done"] }); // one finished job with a title of its own
    w.live.linkSchedule("sch_gone3", "top_job");
    const ev = evidence({ ops: { job_done: op("m_top_job", { titles: ["Reel moments: player shows the whole embed"] }) } });
    assert.deepEqual(plan(w, ev).decisions.map((d) => d.kind), ["keep-recent", "keep-recent", "keep-recent"], "without the option the quiet window holds them");
    const p = plan(w, ev, { scheduleLeftovers: true });
    assert.deepEqual(p.decisions.map((d) => [d.topicId, d.kind, d.leftover]).sort(), [["top_empty", "close", true], ["top_job", "close", true], ["top_launch", "close", true]]);
    const r = await applyPlan({ store: w.store, live: w.live, plan: p, runId: "run_left", now: TODAY });
    assert.deepEqual(r.applied, { merged: 0, closed: 3 });
    const done = rows(w, "SELECT id, done_at, done_kind, outcome_seen_at FROM topic ORDER BY id");
    assert.ok(done.every((d) => d.done_kind === "quiet" && d.outcome_seen_at === d.done_at), "closed quiet and seen (nothing for the founder to read)");
    assert.deepEqual(rows(w, "SELECT 1 FROM topic_post"), [], "no card");
    // and the undo takes them back
    const before = fingerprint(w.store.path);
    undoCleanup({ store: w.store, runId: "run_left", now: TODAY });
    assert.equal(rows(w, "SELECT count(*) AS n FROM topic WHERE done_at IS NOT NULL")[0].n, 0);
    assert.ok(!sameContent(before, fingerprint(w.store.path)));
  });
});

test("--schedule-leftovers keeps what is not a leftover: a live or disabled schedule, running or waiting work, a held topic, a touched one, a title that is a job's own, an unexplained job", async () => {
  await run({}, async (w) => {
    const sched = (id, schedule = `sch_${id}`) => { handoff(w, id, { at: TODAY - HOUR, message: null, title: `retry ${id}` }); w.live.linkSchedule(schedule, id); };
    sched("top_live"); sched("top_disabled"); sched("top_running"); sched("top_held"); sched("top_touched"); sched("top_sameTitle"); sched("top_noevidence"); sched("top_failed");
    w.live.linkJob("job_run", "top_running", TODAY - HOUR);
    w.live.linkJob("job_same", "top_sameTitle", TODAY - HOUR);
    w.live.linkJob("job_unknown", "top_noevidence", TODAY - HOUR);
    w.live.linkJob("job_failed", "top_failed", TODAY - HOUR);
    w.live.addHold({ topicId: "top_held", kind: "tracker", text: "waiting", sourceRef: "item_1" });
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_chip", topicId: "top_touched", reason: "chip", at: TODAY - HOUR });
    const ev = evidence({
      ops: { job_same: op("m_x", { titles: ["retry top_sameTitle"] }) },
      jobs: [{ id: "job_run", status: "running", title: "other" }, { id: "job_failed", status: "failed", finishedAt: TODAY - HOUR, title: "other" }],
      schedules: [{ id: "sch_top_live" }, { id: "sch_top_disabled", disabled: true }],
    });
    const p = plan(w, ev, { scheduleLeftovers: true });
    assert.deepEqual(Object.fromEntries(p.decisions.map((d) => [d.topicId, d.kind])), {
      top_live: "keep-active", top_disabled: "keep-recent", top_running: "keep-active", top_held: "keep-active", top_touched: "keep-touched", top_sameTitle: "keep-recent", top_noevidence: "keep-recent", top_failed: "keep-active",
    });
  });
});

test("--move-job moves one job link and nothing else, and the undo puts it back", async () => {
  await run({}, async (w) => {
    older(w, "top_target", "m_target");
    handoff(w, "top_grab", { jobs: ["job_a", "job_b", "job_c"] });
    w.live.addHold({ topicId: "top_grab", kind: "tracker", text: "waiting", sourceRef: "item_1" });
    const before = fingerprint(w.store.path);
    const move = planMoveJob({ store: w.store, live: w.live, jobId: "job_b", toTopicId: "top_target" });
    assert.deepEqual([move.from, move.to, move.jobsLeft, move.jobsAfter], ["top_grab", "top_target", 2, 1]);
    assert.ok(sameContent(before, fingerprint(w.store.path)), "planning writes nothing");
    const r = await applyMoveJob({ store: w.store, live: w.live, move, runId: "run_move", now: TODAY });
    assert.equal(r.runId, "run_move");
    assert.deepEqual(["job_a", "job_b", "job_c"].map((j) => w.live.jobTopic(j)), ["top_grab", "top_target", "top_grab"]);
    assert.equal(w.live.topic("top_grab").title, "Handoff top_grab", "the title is left alone");
    assert.equal(w.live.topic("top_grab").titleSource, "handoff");
    assert.equal(rows(w, "SELECT count(*) AS n FROM topic_hold WHERE topic_id = 'top_grab'")[0].n, 1, "nothing else moved");
    assert.equal(rows(w, "SELECT count(*) AS n FROM topic_message WHERE topic_id = 'top_grab'")[0].n, 1);
    undoCleanup({ store: w.store, runId: "run_move", now: TODAY });
    assert.ok(sameContent(before, fingerprint(w.store.path)), "the undo brings the store back");
  });
});

test("--move-job refuses a job that is not linked, the same topic, a closed target and another conversation", async () => {
  await run({}, async (w) => {
    older(w, "top_target", "m_target");
    handoff(w, "top_grab", { jobs: ["job_a"] });
    older(w, "top_closed", "m_closed");
    w.live.setDone({ id: "top_closed", at: NOW, kind: "done" });
    w.live.createThread({ project: "ronda", key: "ses_other", liveSessionId: "ses_other", createdBy: "migration" });
    w.live.createTopic({ id: "top_elsewhere", project: "ronda", threadKey: "ses_other", title: "Elsewhere", createdBy: "manta", at: NOW });
    const plan = (jobId, to) => () => planMoveJob({ store: w.store, live: w.live, jobId, toTopicId: to });
    assert.throws(plan("job_nope", "top_target"), /not linked/);
    assert.throws(plan("job_a", "top_grab"), /already in/);
    assert.throws(plan("job_a", "top_closed"), /closed/);
    assert.throws(plan("job_a", "top_elsewhere"), /different conversations/);
    assert.throws(plan("job_a", "top_missing"), /no topic/);
  });
});
