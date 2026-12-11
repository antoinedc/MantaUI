import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, NOW, HOUR, DAY } from "./liveKit.mjs";

const run = async (spec, fn) => {
  const w = makeLive({ thread: false, ...spec });
  try {
    await fn(w);
  } finally {
    w.close();
  }
};
const threadUnit = (project, key, liveSessionId = key) => ({ v: 1, kind: "thread", project, key, liveSessionId });
const topic = (id, project, over = {}) => ({ id, title: `Topic ${id}`, titleSource: "migration", project, startedAt: NOW - 9 * DAY, members: [], work: [], whereItStood: `where ${id}`, conclusion: null, status: "open", ...over });
const chat = (root, project, topics, over = {}) => ({ v: 1, kind: "chat", disposition: "sorted", root, sessions: [root], liveEnd: root, project, projects: project ? [project] : [], topics, ...over });
const plan = (w, runId, units, { startedAt = NOW - HOUR } = {}) => {
  w.store.startRun({ runId, version: 1, startedAt });
  for (const [key, p] of Object.entries(units)) w.store.savePlanUnit({ runId, unitKey: key, plan: p, inputHash: `h_${key}` });
  w.store.finishRun(runId, { ok: true }, startedAt + 1000);
};
const envie = (w) => plan(w, "run_1", {
  "thread:envie": threadUnit("envie", "ses_main"),
  main: chat("ses_main", "envie", [topic("t_main", "envie", { members: [{ sessionId: "ses_main", messageId: "m1", at: NOW - 3 * DAY }] })]),
  old: chat("ses_old", "envie", [topic("t_old", "envie", { kind: "whole", sourceSessions: ["ses_old"], work: [{ sessionId: "ses_job", jobId: "j_old", status: "done", endedAt: NOW - 8 * DAY }] })]),
});

test("boot applies the latest finished plan with zero model calls: the project chat, its topics, the old conversation as a source", async () => {
  let writes = 0;
  await run({ writer: () => { writes++; return "x"; } }, async (w) => {
    envie(w);
    const r = await w.engine.applyLatest();
    assert.deepEqual([r.runId, r.applied, r.failed], ["run_1", 3, 0]);
    assert.deepEqual(w.live.threads().map((t) => [t.project, t.key, t.liveSessionId, t.createdBy]), [["envie", "ses_main", "ses_main", "migration"]]);
    assert.deepEqual(w.live.topicsOfThread("ses_main").map((t) => t.id).sort(), ["t_main", "t_old"]);
    assert.equal(w.live.row("ses_main", "m1").topic_id, "t_main");
    assert.equal(w.live.sourceOfSession("ses_old").topic_id, "t_old");
    assert.equal(w.engine.topicOfMessage("ses_old", "anything"), "t_old", "the whole old conversation is the topic's history");
    assert.equal(writes + w.rec.writer.length + w.rec.posts.length, 0, "no model call and no post");
    assert.equal(w.rec.history.length, 0, "and no history read (nothing in the project chat itself needed it)");
    assert.equal(w.live.applied("run_1") !== null, true);
  });
});

test("applying twice changes nothing; a plan that was undone is not applied", async () => {
  await run({}, async (w) => {
    envie(w);
    await w.engine.applyLatest();
    const counts = w.store.rowCounts();
    const rev = w.live.revisionOf("ses_main");
    await w.engine.applyLatest();
    assert.deepEqual(w.store.rowCounts(), counts);
    assert.equal(w.live.revisionOf("ses_main"), rev, "no change, no new revision");
  });
  await run({}, async (w) => {
    envie(w);
    w.store.undoRun("run_1");
    assert.equal((await w.engine.applyLatest()).runId, null, "undone runs are never the latest finished");
    assert.deepEqual(w.live.threads(), []);
    assert.deepEqual(await w.engine.applyLatest(), { applied: 0, failed: 0, runId: null });
  });
});

test("each migrated project's old conversations leave the sidebar (topicSource); the project chat itself and chats of projects with no project chat do not", async () => {
  await run({}, async (w) => {
    plan(w, "run_1", {
      "thread:envie": threadUnit("envie", "ses_main"),
      main: chat("ses_main", "envie", [topic("t_main", "envie", { members: [{ sessionId: "ses_main", messageId: "m1", at: NOW }] })]),
      old: chat("ses_old", "envie", [topic("t_old", "envie", { members: [{ sessionId: "ses_old", messageId: "o1", at: NOW }] })], { sessions: ["ses_old", "ses_old2"], liveEnd: "ses_old2" }),
      lonely: chat("ses_lonely", "ronda", [topic("t_l", "ronda", { members: [{ sessionId: "ses_lonely", messageId: "l1", at: NOW }] })]),
      spanning: chat("ses_span", null, [topic("t_s", "envie", { members: [{ sessionId: "ses_span", messageId: "s1", at: NOW }] })], { projects: ["envie", "ronda"], fromHome: true }),
      plain: chat("ses_plain", "envie", [], { disposition: "sorted" }),
    });
    await w.engine.applyLatest();
    const f = w.engine.roleFacts();
    assert.deepEqual([...f.topicSources].sort(), ["ses_old", "ses_old2"]);
    assert.deepEqual([...f.projectChats], ["ses_main"]);
  });
});

test("a later plan that prefers another chat is never applied (the migration is applied once); the project chat's live session still follows the handoff chain", async () => {
  await run({ successors: { ses_main: "ses_main2" } }, async (w) => {
    envie(w);
    await w.engine.applyLatest();
    assert.equal(w.live.threadByKey("ses_main").liveSessionId, "ses_main2", "follows the chain");
    plan(w, "run_2", {
      "thread:envie": threadUnit("envie", "ses_other"),
      other: chat("ses_other", "envie", [topic("t_other", "envie", { members: [{ sessionId: "ses_other", messageId: "x1", at: NOW }] })]),
      main: chat("ses_main", "envie", [topic("t_main", "envie", { members: [{ sessionId: "ses_main", messageId: "m1", at: NOW - 3 * DAY }] })]),
    }, { startedAt: NOW });
    const r = await w.engine.applyLatest();
    assert.equal(r.runId, "run_1", "the run that was applied is the only one that is applied");
    assert.deepEqual(w.live.threads().map((t) => [t.project, t.key]), [["envie", "ses_main"]]);
    assert.ok(!w.live.topic("t_other"), "the later plan wrote nothing");
    assert.equal(w.engine.roleFacts().topicSources.has("ses_other"), false);
  });
});

test("the founder's rows win: a message moved by the person stays where they put it (a later plan is not applied)", async () => {
  await run({}, async (w) => {
    envie(w);
    await w.engine.applyLatest();
    await w.engine.move({ sessionId: "ses_main", messageId: "m1", toTopicId: "t_old" });
    plan(w, "run_2", {
      "thread:envie": threadUnit("envie", "ses_main"),
      main: chat("ses_main", "envie", [topic("t_main", "envie", { members: [{ sessionId: "ses_main", messageId: "m1", at: NOW - 3 * DAY }] })]),
      old: chat("ses_old", "envie", [topic("t_old", "envie", { kind: "whole", sourceSessions: ["ses_old"] })]),
    }, { startedAt: NOW });
    await w.engine.applyLatest();
    assert.equal(w.live.row("ses_main", "m1").topic_id, "t_old");
    assert.equal(w.live.row("ses_main", "m1").reason, "moved");
  });
});

/** The project chat's own conversation is one whole-conversation topic; `messagesOf` is what the bounded read answers. */
async function applyWholeChat(w, messagesOf) {
  w.deps.messagesOf = messagesOf;
  w.restart();
  plan(w, "run_1", {
    "thread:envie": threadUnit("envie", "ses_main"),
    main: chat("ses_main", "envie", [topic("t_whole", "envie", { kind: "whole", sourceSessions: ["ses_main"] })]),
  });
  await w.engine.applyLatest();
}

test("a whole-conversation topic in the project chat's own lineage becomes explicit messages (so the chat can go on with plain ones) and is no longer a source", async () => {
  const messagesOf = async (sid) => ({ complete: true, sessions: { [sid]: [{ id: "h1", at: NOW - 9 * DAY, text: "hello" }, { id: "h2", at: NOW - 8 * DAY, text: "world" }, { id: "bg", at: NOW - 7 * DAY, text: "tick" }] } });
  await run({ origins: { bg: "schedule" } }, async (w) => {
    await applyWholeChat(w, messagesOf);
    assert.equal(w.live.sourceOfSession("ses_main"), null);
    assert.deepEqual(w.live.rowsOfSession("ses_main").map((r) => [r.message_id, r.topic_id, r.reason]).sort(), [["h1", "t_whole", "migration"], ["h2", "t_whole", "migration"]], "a background message is not a person's");
    assert.equal((await w.engine.membership({ sessionId: "ses_main" })).sessionTopic, null);
  });
});

test("a read that can't be completed leaves the source row for the next pass", async () => {
  await run({}, async (w) => {
    await applyWholeChat(w, async () => ({ complete: false, sessions: {} }));
    assert.equal(w.live.sourceOfSession("ses_main").topic_id, "t_whole");
    assert.equal((await w.engine.membership({ sessionId: "ses_main" })).sessionTopic, null, "never shown as a whole-session topic while it is the project chat");
  });
});

test("the work a plan attached becomes job links: the live job's topic is In progress, the ended one's work is listed", async () => {
  await run({ jobs: [job("j_live", { parentSessionID: "ses_main" }), job("j_old", { status: "done", finishedAt: NOW - 8 * DAY, createdAt: NOW - 9 * DAY })] }, async (w) => {
    plan(w, "run_1", {
      "thread:envie": threadUnit("envie", "ses_main"),
      main: chat("ses_main", "envie", [topic("t_main", "envie", { members: [{ sessionId: "ses_main", messageId: "m1", at: NOW - 2 * HOUR }], work: [{ sessionId: "ses_child_j_live", jobId: "j_live", status: "running", endedAt: null }] })]),
      old: chat("ses_old", "envie", [topic("t_old", "envie", { members: [{ sessionId: "ses_old", messageId: "o1", at: NOW - 9 * DAY }], work: [{ sessionId: "ses_job", jobId: "j_old", status: "done", endedAt: NOW - 8 * DAY }, { sessionId: "ses_sub", jobId: null, status: "done" }] })]),
    });
    await w.engine.applyLatest();
    assert.equal(w.engine.topicOfJob("j_live"), "t_main");
    assert.equal(w.engine.topicOfJob("j_old"), "t_old");
    const topics = Object.fromEntries((await w.engine.thread({ sessionId: "ses_main" })).topics.map((t) => [t.id, t]));
    assert.equal(topics.t_main.status, "inProgress");
    assert.deepEqual(topics.t_old.work.map((x) => x.key), ["j_old"]);
    assert.equal(await w.engine.floorSweep(), 0, "the floor finds those jobs already placed");
  });
});

test("migration never deletes, posts or edits anything outside the topic store: no synthetic, no session write, no history write", async () => {
  await run({}, async (w) => {
    envie(w);
    await w.engine.sweep();
    assert.deepEqual(w.rec.posts, []);
    assert.ok(w.rec.history.every((h) => ["firstAfter", "texts", "humansBefore", "lastExchanges", "lastAnswer"].includes(h.op)), "only reads");
    assert.equal(w.live.post("t_main", "outcome"), null, "nothing queued to post for a migrated topic");
  });
});

test("the migration is applied once: a later plan never undoes Manta's rename or Done, never touches a plain message in the project chat, adds no topic and posts nothing", async () => {
  await run({}, async (w) => {
    envie(w);
    await w.engine.applyLatest();
    // Manta renames a migrated topic and closes another; a person sends a plain message in the project chat
    assert.deepEqual(w.engine.lead.title({ sessionId: "ses_main", topicId: "t_main", title: "Renamed by Manta" }), { ok: true });
    assert.equal((await w.engine.lead.done({ sessionId: "ses_main", topicId: "t_old", conclusion: "Settled.", kind: "done" })).ok, true);
    const doneAt = w.live.topic("t_old").doneAt;
    const posts = w.rec.posts.length;
    assert.equal(w.live.rowsOfSession("ses_main").some((r) => r.message_id === "m_plain"), false);
    // a newer plan: other titles, both topics open, and a plan that would pull the plain message into a topic beside a brand-new migration topic
    plan(w, "run_2", {
      "thread:envie": threadUnit("envie", "ses_main"),
      main: chat("ses_main", "envie", [
        topic("t_main", "envie", { title: "Planner title", members: [{ sessionId: "ses_main", messageId: "m1", at: NOW - 3 * DAY }, { sessionId: "ses_main", messageId: "m_plain", at: NOW - HOUR }] }),
        topic("t_fresh", "envie", { members: [{ sessionId: "ses_main", messageId: "m_other", at: NOW - HOUR }] }),
      ]),
      old: chat("ses_old", "envie", [topic("t_old", "envie", { title: "Planner old title", kind: "whole", sourceSessions: ["ses_old"], status: "open" })]),
    }, { startedAt: NOW });
    const counts = w.store.rowCounts();
    for (let i = 0; i < 2; i++) await w.engine.sweep();
    assert.equal(w.live.topic("t_main").title, "Renamed by Manta");
    assert.equal(w.live.topic("t_old").doneAt, doneAt, "Manta's Done stands");
    assert.equal(w.live.rowsOfSession("ses_main").some((r) => r.message_id === "m_plain"), false, "a plain message in the project chat has no topic");
    assert.ok(!w.live.topic("t_fresh"), "no migration topic was added beside Manta's");
    assert.deepEqual(w.store.rowCounts(), counts);
    assert.equal(w.rec.posts.length, posts, "no card is posted twice");
    assert.equal(w.store.appliedRun().runId, "run_1");
  });
});

test("a crash in the middle of applying run A still resumes A's unapplied units — and nothing of the newer run B", async () => {
  await run({}, async (w) => {
    envie(w);
    // as a crash leaves it: the thread unit applied, the others still planned
    w.store.savePlanUnit({ runId: "run_1", unitKey: "thread:envie", state: "applied", plan: threadUnit("envie", "ses_main"), inputHash: "h" });
    plan(w, "run_2", {
      "thread:envie": threadUnit("envie", "ses_main"),
      main: chat("ses_main", "envie", [topic("t_b", "envie", { members: [{ sessionId: "ses_main", messageId: "mb", at: NOW }] })]),
    }, { startedAt: NOW });
    const r = await w.engine.applyLatest();
    assert.equal(r.runId, "run_1");
    assert.deepEqual(w.live.topicsOfThread("ses_main").map((t) => t.id).sort(), ["t_main", "t_old"]);
    assert.ok(!w.live.topic("t_b"));
  });
});
