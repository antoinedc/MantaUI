import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, NOW, HOUR, DAY } from "./liveKit.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};
const humans = (...rows) => (a) => (a.op === "humansBefore" ? { rows: rows.map(([id, at, text]) => ({ id, at, text })) } : {});

test("a delegate job started from a project-chat turn creates exactly one topic on the message it answers; a second launch from the same message reuses it", async () => {
  const jobs = [job("j1", { title: "Fix the exports" }), job("j2", { title: "Check the numbers", createdAt: NOW - 30 * 60_000 })];
  await run({ jobs, history: humans(["m_ask", NOW - 2 * HOUR, "Please fix the export of addresses"]) }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 2);
    const topics = w.live.topicsOfThread("ses_chat");
    assert.equal(topics.length, 1, "one topic for one message");
    assert.deepEqual([topics[0].createdBy, topics[0].title], ["handoff", "Fix the exports"]);
    assert.equal(w.live.row("ses_chat", "m_ask").topic_id, topics[0].id);
    assert.equal(w.live.row("ses_chat", "m_ask").reason, "handoff");
    assert.equal(w.engine.topicOfJob("j1"), topics[0].id);
    assert.equal(w.engine.topicOfJob("j2"), topics[0].id);
    assert.equal(await w.engine.floorSweep(), 0, "idempotent: durable links say which jobs are placed");
  });
});

test("a launch from a message that is already in a topic just links the work", async () => {
  await run({ jobs: [job("j1")], history: humans(["m_ask", NOW - 2 * HOUR, "x"]) }, async (w) => {
    w.topic("t_a", { messages: ["m_ask"], title: "Already here" });
    await w.engine.floorSweep();
    assert.deepEqual(w.live.topicsOfThread("ses_chat").map((t) => t.id), ["t_a"]);
    assert.equal(w.engine.topicOfJob("j1"), "t_a");
  });
});

test("the request the work ran for names the message (before any guess from the history)", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1" })], sourceMessages: { ses_c1: "m_request" }, history: humans(["m_other", NOW - 3 * HOUR, "something else"]) }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.live.row("ses_chat", "m_request").topic_id, w.engine.topicOfJob("j1"));
    assert.equal(w.live.row("ses_chat", "m_other"), null);
    assert.equal(w.rec.history.length, 0, "no history read when the request says it");
  });
});

test("the newest message a PERSON typed before the launch is used: background messages are skipped", async () => {
  await run({ jobs: [job("j1")], origins: { m_sched: "schedule" }, history: humans(["m_sched", NOW - 70 * 60_000, "check on it"], ["m_person", NOW - 2 * HOUR, "build it"]) }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.live.row("ses_chat", "m_person").reason, "handoff");
    assert.equal(w.live.row("ses_chat", "m_sched"), null);
  });
});

test("a job whose message can't be found still gets a topic (without a member), titled from the job — never from its slug", async () => {
  await run({ jobs: [job("j1", { title: "", name: "fix-cut-off-addresses", prompt: "Fix the cut-off addresses." })] }, async (w) => {
    await w.engine.floorSweep();
    const [t] = w.live.topicsOfThread("ses_chat");
    assert.ok(t);
    assert.doesNotMatch(t.title, /^[a-z]+(-[a-z]+)+$/);
    assert.deepEqual(w.live.membersOfTopic(t.id), []);
  });
});

test("jobs from a session that is not in a project chat, jobs older than a day and superseded rounds are left alone", async () => {
  const jobs = [job("far", { parentSessionID: "ses_elsewhere" }), job("old", { createdAt: NOW - 2 * DAY }), job("r1", { supersededBy: "r2" }), job("noparent", { parentSessionID: null })];
  await run({ jobs }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 0);
    assert.deepEqual(w.live.topicsOfThread("ses_chat"), []);
  });
});

test("work started from a topic's old conversation joins that topic", async () => {
  await run({ jobs: [job("j1", { parentSessionID: "ses_old" })] }, async (w) => {
    w.topic("t_h", { messages: [], createdBy: "migration" });
    w.store.write((h) => h.run("INSERT INTO topic_source (session_id, topic_id, run_id) VALUES ('ses_old', 't_h', 'r')"));
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_h");
    assert.equal(w.live.topicsOfThread("ses_chat").length, 1);
  });
});

test("a RECURRING schedule made in the project chat gets a topic and the link phase 4 reads; a one-shot or a notify does not", async () => {
  const schedule = [
    { id: "sch_1", recurring: true, kind: "prompt", sessionID: "ses_chat", prompt: "Check the App Store review of 2.4. Report back.", createdAt: NOW - HOUR, label: "" },
    { id: "sch_once", recurring: false, kind: "prompt", sessionID: "ses_chat", prompt: "once", createdAt: NOW - HOUR },
    { id: "sch_note", recurring: true, kind: "notify", sessionID: "ses_chat", prompt: "ping", createdAt: NOW - HOUR },
    { id: "sch_far", recurring: true, kind: "prompt", sessionID: "ses_elsewhere", prompt: "far", createdAt: NOW - HOUR },
  ];
  await run({ schedule, history: humans(["m_ask", NOW - 2 * HOUR, "keep an eye on the review"]) }, async (w) => {
    await w.engine.floorSweep();
    const topicId = w.engine.topicOfScheduleJob("sch_1");
    assert.ok(topicId);
    assert.equal(w.live.topic(topicId).title, "Check the App Store review of 2.4.");
    assert.equal(w.live.row("ses_chat", "m_ask").topic_id, topicId);
    for (const id of ["sch_once", "sch_note", "sch_far"]) assert.equal(w.engine.topicOfScheduleJob(id), null, id);
    assert.deepEqual(w.live.scheduleIdsOf(topicId), ["sch_1"]);
  });
});

test("ensureTopicForWork is the contract call: an unplaced session answers { topicId: null }; a message in a topic is reused", async () => {
  await run({}, async (w) => {
    assert.deepEqual(w.engine.ensureTopicForWork({ sessionId: "ses_nowhere", messageId: "m", kind: "delegate", title: "x", jobId: "j" }), { topicId: null });
    const a = w.engine.ensureTopicForWork({ sessionId: "ses_chat", messageId: "m_1", kind: "handoff", title: "Do the thing", jobId: "j1", at: NOW });
    const b = w.engine.ensureTopicForWork({ sessionId: "ses_chat", messageId: "m_1", kind: "task", title: "Do another", jobId: "j2", at: NOW });
    assert.equal(a.topicId, b.topicId);
    assert.equal(w.live.topicsOfThread("ses_chat").length, 1);
  });
});

test("at most ten jobs are placed per pass (the rest wait for the next)", async () => {
  const jobs = Array.from({ length: 13 }, (_, i) => job(`j${i}`, { createdAt: NOW - HOUR + i }));
  await run({ jobs, history: humans(["m_ask", NOW - 2 * HOUR, "go"]) }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 10);
    assert.equal(await w.engine.floorSweep(), 3);
  });
});

test("a pass made before any project chat exists finds nothing, and the next pass (after one exists) still runs", async () => {
  await run({ thread: false, jobs: [job("j1")], history: humans(["m_ask", NOW - 2 * HOUR, "go"]) }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 0);
    w.live.createThread({ project: "envie", key: "ses_chat", liveSessionId: "ses_chat", createdBy: "migration" });
    assert.equal(await w.engine.floorSweep(), 1, "the earlier pass left no stale guard behind");
  });
});

test("the floor uses the one founder test: after recording began a message with no origin record is a program's; a slash command a person ran is theirs; older ones are theirs unless flagged", async () => {
  const COVER = NOW - 3 * HOUR;
  const rows = humans(["m_prog", NOW - 70 * 60_000, "monitor report"], ["m_cmd", NOW - 100 * 60_000, "/plan it"], ["m_old", NOW - 4 * HOUR, "typed long ago"]);
  const ask = async (spec) => {
    let found;
    await run({ jobs: [job("j1")], history: rows, coverageStart: COVER, ...spec }, async (w) => {
      await w.engine.floorSweep();
      found = w.live.membersOfTopic(w.engine.topicOfJob("j1")).map((m) => m.message_id);
    });
    return found;
  };
  assert.deepEqual(await ask({ commands: { m_cmd: { name: "plan" } } }), ["m_cmd"], "the command is the person's; the program's message is skipped");
  assert.deepEqual(await ask({}), ["m_old"], "with no command record, only the message from before recording began is the person's");
});
