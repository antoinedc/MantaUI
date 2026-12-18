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

test("a delegate job started from a project-chat turn creates NO topic: not on the message it answers, not for a second launch; it stays with the chat and is not looked at again", async () => {
  const jobs = [job("j1", { title: "Fix the exports" }), job("j2", { title: "Check the numbers", createdAt: NOW - 30 * 60_000 })];
  await run({ jobs, history: humans(["m_ask", NOW - 2 * HOUR, "Please fix the export of addresses"]) }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 0);
    assert.deepEqual(w.live.topicsOfThread("ses_chat"), [], "no topic made");
    assert.equal(w.live.row("ses_chat", "m_ask"), null, "the launching message is not placed anywhere");
    assert.equal(w.engine.topicOfJob("j1"), null);
    assert.equal(w.engine.topicOfJob("j2"), null);
    const reads = w.rec.history.length;
    assert.equal(await w.engine.floorSweep(), 0);
    assert.equal(w.rec.history.length, reads, "a job that belongs to no topic is not looked at again");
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

test("the request the work ran for names the message (before any guess from the history): the job joins the topic that message is in, and makes none when it is in none", async () => {
  const spec = { jobs: [job("j1", { childSessionID: "ses_c1" })], sourceMessages: { ses_c1: "m_request" }, history: humans(["m_other", NOW - 3 * HOUR, "something else"]) };
  await run(spec, async (w) => {
    w.topic("t_req", { messages: ["m_request"] });
    w.topic("t_other", { messages: ["m_other"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_req");
    assert.equal(w.rec.history.length, 0, "no history read when the request says it");
  });
  await run(spec, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), null);
    assert.deepEqual(w.live.topicsOfThread("ses_chat"), []);
  });
});

test("the newest message a PERSON typed before the launch is the one used: background messages are skipped", async () => {
  await run({ jobs: [job("j1")], origins: { m_sched: "schedule" }, history: humans(["m_sched", NOW - 70 * 60_000, "check on it"], ["m_person", NOW - 2 * HOUR, "build it"]) }, async (w) => {
    w.topic("t_person", { messages: ["m_person"] });
    w.topic("t_sched", { messages: ["m_sched"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_person");
  });
});

test("a job whose message can't be found belongs to no topic: none is made from the job's title or its slug", async () => {
  await run({ jobs: [job("j1", { title: "", name: "fix-cut-off-addresses", prompt: "Fix the cut-off addresses." })] }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 0);
    assert.deepEqual(w.live.topicsOfThread("ses_chat"), []);
    assert.equal(w.engine.topicOfJob("j1"), null);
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

test("a RECURRING schedule never creates a topic: from a message with no topic it makes none and links nothing; a one-shot, a notify and a far chat are left alone", async () => {
  const schedule = [
    { id: "sch_1", recurring: true, kind: "prompt", sessionID: "ses_chat", prompt: "Check the App Store review of 2.4. Report back.", createdAt: NOW - HOUR, label: "" },
    { id: "sch_once", recurring: false, kind: "prompt", sessionID: "ses_chat", prompt: "once", createdAt: NOW - HOUR },
    { id: "sch_note", recurring: true, kind: "notify", sessionID: "ses_chat", prompt: "ping", createdAt: NOW - HOUR },
    { id: "sch_far", recurring: true, kind: "prompt", sessionID: "ses_elsewhere", prompt: "far", createdAt: NOW - HOUR },
  ];
  await run({ schedule, history: humans(["m_ask", NOW - 2 * HOUR, "keep an eye on the review"]) }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 0);
    assert.deepEqual(w.live.topicsOfThread("ses_chat"), [], "no topic made for a schedule");
    for (const id of ["sch_1", "sch_once", "sch_note", "sch_far"]) assert.equal(w.engine.topicOfScheduleJob(id), null, id);
    assert.equal(w.live.row("ses_chat", "m_ask"), null, "and its message is not placed");
  });
});

test("a recurring schedule joins the topic its message already has (the link phase 4 reads); one the lead names a few minutes later is linked then, not before", async () => {
  const schedule = [{ id: "sch_1", recurring: true, kind: "prompt", sessionID: "ses_chat", prompt: "Check the review.", createdAt: NOW - HOUR }];
  await run({ schedule, history: humans(["m_ask", NOW - 2 * HOUR, "keep an eye on the review"]) }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfScheduleJob("sch_1"), null);
    w.clock.now += 5 * 60_000;
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfScheduleJob("sch_1"), null, "not looked at again before ten minutes");
    w.topic("t_a", { messages: ["m_ask"], title: "Review watch" });
    w.clock.now += 6 * 60_000;
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfScheduleJob("sch_1"), "t_a");
    assert.deepEqual(w.live.scheduleIdsOf("t_a"), ["sch_1"]);
    assert.deepEqual(w.live.topicsOfThread("ses_chat").map((t) => t.id), ["t_a"], "still only the lead's topic");
  });
});

test("a job that names a topic of its chat joins it, with the message it answers; it makes no topic of its own", async () => {
  await run({ jobs: [job("j1", { topicId: "t_logo", turnMessageId: "m_reply" })], history: (a) => (a.op === "texts" ? { texts: { m_reply: "yeah we'd need another plain dot" } } : humans(["m_other", NOW - 3 * HOUR, "older"])(a)) }, async (w) => {
    w.topic("t_logo", { title: "Logo redesign", messages: ["m_first"] });
    assert.equal(await w.engine.floorSweep(), 1);
    assert.deepEqual(w.live.topicsOfThread("ses_chat").map((t) => t.id), ["t_logo"]);
    assert.equal(w.engine.topicOfJob("j1"), "t_logo");
    assert.equal(w.live.row("ses_chat", "m_reply").topic_id, "t_logo", "the reply joins the topic");
    assert.equal(w.live.row("ses_chat", "m_other"), null);
  });
});

test("the named topic wins over the job it continues, the branch it is on and the message's own topic; a message already in a topic stays there", async () => {
  const jobs = [job("j0", { branch: "retry-logo" }), job("j1", { topicId: "t_named", turnMessageId: "m_reply", continues: "j0", branch: "retry-logo" })];
  await run({ jobs, history: (a) => (a.op === "texts" ? { texts: { m_reply: "go on" } } : {}) }, async (w) => {
    w.topic("t_old", { messages: ["m_reply"] });
    w.topic("t_named", { title: "Named" });
    w.live.linkJob("j0", "t_old", NOW - 2 * HOUR);
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_named");
    assert.equal(w.live.row("ses_chat", "m_reply").topic_id, "t_old", "a message that has a topic is not moved");
  });
});

test("a named topic of ANOTHER chat's thread (or one that is gone) is ignored: the job joins no topic (and none is made for it)", async () => {
  await run({ jobs: [job("j1", { topicId: "t_foreign" }), job("j2", { topicId: "t_gone" })], history: humans(["m_ask", NOW - 2 * HOUR, "build it"]) }, async (w) => {
    w.live.createThread({ project: "other", key: "ses_other_chat", liveSessionId: "ses_other_chat", createdBy: "migration" });
    w.live.createTopic({ id: "t_foreign", project: "other", threadKey: "ses_other_chat", title: "Theirs", createdBy: "manta", at: NOW - HOUR });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), null, "not joined to the other chat's topic, and no topic made for it");
    assert.equal(w.engine.topicOfJob("j2"), null);
    assert.equal(w.live.topicsOfThread("ses_other_chat").length, 1);
    assert.deepEqual(w.live.topicsOfThread("ses_chat"), []);
    assert.equal(w.live.jobsOfTopic("t_foreign").length, 0);
    assert.equal(w.live.row("ses_chat", "m_ask"), null);
  });
});

test("the launch's message is the user message its turn answered, not the newest human message before the launch", async () => {
  const hist = (a) =>
    a.op === "texts" ? { texts: { m_pizza: "have the still version be without it being sliced" } }
    : a.op === "humansBefore" ? { rows: [{ id: "m_dot", at: NOW - HOUR - 48_000, text: "yeah we'd need another plain dot for the map" }, { id: "m_pizza", at: NOW - HOUR - 96_000, text: "have the still version be without it being sliced" }] }
    : {};
  await run({ jobs: [job("j1", { turnMessageId: "m_pizza" })], history: hist }, async (w) => {
    w.topic("t_pizza", { messages: ["m_pizza"] });
    w.topic("t_dot", { messages: ["m_dot"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_pizza", "the newer message is not the one answered");
  });
});

test("a turn message that is not found falls back to the newest person's message; the request's own message still comes first", async () => {
  const hist = (a) => (a.op === "texts" ? { texts: {} } : humans(["m_person", NOW - 2 * HOUR, "build it"])(a));
  await run({ jobs: [job("j2", { turnMessageId: "m_nowhere", createdAt: NOW - HOUR + 1 })], history: hist }, async (w) => {
    w.topic("t_person", { messages: ["m_person"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j2"), "t_person");
  });
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", turnMessageId: "m_reply" })], sourceMessages: { ses_c1: "m_request" }, history: (a) => (a.op === "texts" ? { texts: { m_reply: "go" } } : {}) }, async (w) => {
    w.topic("t_request", { messages: ["m_request"] });
    w.topic("t_reply", { messages: ["m_reply"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_request");
  });
});

test("a job that names a tracker item joins the topic of that item's earlier job in the thread; another thread's job, or none, does not", async () => {
  const jobs = [job("j0"), job("j1", { createdAt: NOW - 30 * 60_000, itemRef: { item: "#12", project: "envie" } }), job("j2", { createdAt: NOW - 20 * 60_000, itemRef: { item: "#99", project: "envie" } })];
  const items = { "#12": ["j0", "j1"], "#99": ["j2"] };
  await run({ jobs, jobsOnItem: (ref) => items[ref.item] ?? [], history: humans(["m_ask", NOW - 3 * HOUR, "build it"]) }, async (w) => {
    w.topic("t_a", { title: "Billing" });
    w.live.linkJob("j0", "t_a", NOW - 2 * HOUR);
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_a", "the same item");
    assert.notEqual(w.engine.topicOfJob("j2"), "t_a", "an item no earlier job of the thread worked on");
  });
});

test("ensureTopicForWork is the contract call, and it never makes a topic: an unplaced session answers { topicId: null }; a message in a topic is reused; a message in none gets null", async () => {
  await run({}, async (w) => {
    assert.deepEqual(w.engine.ensureTopicForWork({ sessionId: "ses_nowhere", messageId: "m", kind: "delegate", title: "x", jobId: "j" }), { topicId: null });
    assert.deepEqual(w.engine.ensureTopicForWork({ sessionId: "ses_chat", messageId: "m_1", kind: "handoff", title: "Do the thing", jobId: "j1", at: NOW }), { topicId: null });
    assert.deepEqual(w.live.topicsOfThread("ses_chat"), [], "no topic was made");
    assert.equal(w.engine.topicOfJob("j1"), null);
    w.topic("t_a", { messages: ["m_1"] });
    const a = w.engine.ensureTopicForWork({ sessionId: "ses_chat", messageId: "m_1", kind: "task", title: "Do another", jobId: "j2", at: NOW });
    assert.equal(a.topicId, "t_a");
    assert.equal(w.engine.topicOfJob("j2"), "t_a");
    assert.equal(w.live.topicsOfThread("ses_chat").length, 1);
  });
});

test("at most ten jobs are placed per pass (the rest wait for the next)", async () => {
  const jobs = Array.from({ length: 13 }, (_, i) => job(`j${i}`, { createdAt: NOW - HOUR + i }));
  await run({ jobs, history: humans(["m_ask", NOW - 2 * HOUR, "go"]) }, async (w) => {
    w.topic("t_a", { messages: ["m_ask"] });
    assert.equal(await w.engine.floorSweep(), 10);
    assert.equal(await w.engine.floorSweep(), 3);
  });
});

test("a pass made before any project chat exists finds nothing, and the next pass (after one exists) still runs", async () => {
  await run({ thread: false, jobs: [job("j1")], history: humans(["m_ask", NOW - 2 * HOUR, "go"]) }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 0);
    w.live.createThread({ project: "envie", key: "ses_chat", liveSessionId: "ses_chat", createdBy: "migration" });
    w.topic("t_a", { messages: ["m_ask"] });
    assert.equal(await w.engine.floorSweep(), 1, "the earlier pass left no stale guard behind");
  });
});

test("the floor uses the one founder test: after recording began a message with no origin record is a program's; a slash command a person ran is theirs; older ones are theirs unless flagged", async () => {
  const COVER = NOW - 3 * HOUR;
  const rows = humans(["m_prog", NOW - 70 * 60_000, "monitor report"], ["m_cmd", NOW - 100 * 60_000, "/plan it"], ["m_old", NOW - 4 * HOUR, "typed long ago"]);
  const ask = async (spec) => {
    let found;
    await run({ jobs: [job("j1")], history: rows, coverageStart: COVER, ...spec }, async (w) => {
      for (const m of ["m_prog", "m_cmd", "m_old"]) w.topic(`t_${m}`, { messages: [m] });
      await w.engine.floorSweep();
      found = w.engine.topicOfJob("j1");
    });
    return found;
  };
  assert.equal(await ask({ commands: { m_cmd: { name: "plan" } } }), "t_m_cmd", "the command is the person's; the program's message is skipped");
  assert.equal(await ask({}), "t_m_old", "with no command record, only the message from before recording began is the person's");
});

// ---------- live feedback, phase 1: agent work joins its topic; no "Untitled task" ----------

const untitled = (id, over = {}) => job(id, { title: "", name: `slug-${id}`, prompt: "", ...over });
const topicsOf = (w) => w.live.topicsOfThread("ses_chat");

test("a follow-up round joins the topic of the job it continues, whatever message it came from", async () => {
  const rows = [["m_again", NOW - 90 * 60_000, "send it to review again"]];
  await run({ jobs: [job("j1", { status: "done", finishedAt: NOW - 3 * HOUR, createdAt: NOW - 5 * HOUR })], history: humans(...rows) }, async (w) => {
    w.topic("t_first", { messages: ["m_ask"] });
    w.live.linkJob("j1", "t_first", NOW - 5 * HOUR);
    Object.assign(w.state.jobs[0], { supersededBy: "j2" });
    w.state.jobs.push(job("j2", { continues: "j1", createdAt: NOW - HOUR }));
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j2"), "t_first");
    assert.equal(topicsOf(w).length, 1);
    assert.equal(w.live.row("ses_chat", "m_again"), null, "no member was made for the follow-up");
  });
});

test("a job on a branch that already has a topic joins that topic; a job on another branch, or on none, does not", async () => {
  await run({ jobs: [job("j1", { branch: "multica/fix-exports", createdAt: NOW - 5 * HOUR })], history: humans(["m_later", NOW - 90 * 60_000, "ok, review it"]) }, async (w) => {
    w.topic("t_a", { messages: [] });
    w.live.linkJob("j1", "t_a", NOW - 5 * HOUR);
    w.state.jobs.push(job("j2", { branch: "multica/fix-exports", createdAt: NOW - HOUR }));
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j2"), "t_a", "same branch");
    w.state.jobs.push(job("j3", { branch: "multica/other", createdAt: NOW - 40 * 60_000 }));
    w.state.jobs.push(job("j4", { branch: null, createdAt: NOW - 10 * 60_000 }));
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j3"), null, "another branch");
    assert.equal(w.engine.topicOfJob("j4"), null, "no branch is no evidence");
    assert.equal(topicsOf(w).length, 1);
  });
});

test("two jobs of one request record share the topic that request's message is in", async () => {
  const jobs = [job("j1", { childSessionID: "ses_c1" }), job("j2", { childSessionID: "ses_c2", createdAt: NOW - 30 * 60_000 })];
  await run({ jobs, sourceMessages: { ses_c1: "m_req", ses_c2: "m_req" } }, async (w) => {
    w.topic("t_req", { messages: ["m_req"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_req");
    assert.equal(w.engine.topicOfJob("j2"), "t_req");
    assert.equal(topicsOf(w).length, 1);
  });
});

test("a placeholder topic is titled by the request record first, then the job's real title; 'Untitled task' and slugs are never a title", async () => {
  await run({ jobs: [job("j1", { title: "Fix the exports", childSessionID: "ses_c1" })], requestTitles: { ses_c1: "Exports lose addresses" } }, async (w) => {
    handoffTopic(w, "t_h", { jobId: "j1" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_h").title, "Exports lose addresses");
  });
  await run({ jobs: [job("j1", { title: "Fix the exports" })] }, async (w) => {
    handoffTopic(w, "t_h", { jobId: "j1" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_h").title, "Fix the exports", "the job's own title when no request names it");
  });
  await run({ jobs: [untitled("j1")] }, async (w) => {
    handoffTopic(w, "t_h", { jobId: "j1" });
    await w.engine.floorSweep();
    assert.doesNotMatch(w.live.topic("t_h").title, /^slug-/i);
    assert.equal(w.live.topic("t_h").title, "Untitled task", "nothing real to rename it to");
  });
});

test("a topic made before its job had a title is renamed within one sweep when the title lands, and a person's own rename is left alone", async () => {
  await run({ jobs: [untitled("j1")] }, async (w) => {
    handoffTopic(w, "t_h", { jobId: "j1" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_h").title, "Untitled task");
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_h").title, "Untitled task", "nothing to rename it to yet");
    Object.assign(w.state.jobs[0], { title: "Fix the exports" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_h").title, "Fix the exports");
  });
  await run({ jobs: [untitled("j1")] }, async (w) => {
    handoffTopic(w, "t_h", { jobId: "j1" });
    w.live.setTitle("t_h", "Untitled task", "user");
    Object.assign(w.state.jobs[0], { title: "Fix the exports" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_h").title, "Untitled task", "a title the person set is theirs");
  });
});

test("the 'Untitled task' topic a box already has is renamed by the next sweep", async () => {
  await run({ jobs: [job("j1", { title: "Pro plan upgrade link" })] }, async (w) => {
    w.topic("t_bad", { title: "Untitled task", messages: [], createdBy: "handoff" });
    w.live.setTitle("t_bad", "Untitled task", "handoff");
    w.live.linkJob("j1", "t_bad", NOW - HOUR);
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_bad").title, "Pro plan upgrade link");
  });
});

// ---------- live feedback, phase 2 follow-up: a placeholder topic whose job record is gone ----------

const LAUNCH_TEXT = "Please add the invoice export to the billing page. It should be a CSV.";
const launchHistory = (a) => (a.op === "texts" ? { texts: { m_ask: LAUNCH_TEXT } } : { rows: [] });
/** A handoff topic the way the floor made it: one member (the message that launched the work, reason "handoff") and the job it ran. */
const handoffTopic = (w, id, { title = "Untitled task", source = "handoff", jobId = "j_gone" } = {}) => {
  w.topic(id, { title, messages: [], createdBy: "handoff" });
  w.live.setTitle(id, title, source);
  w.live.setRow({ sessionId: "ses_chat", messageId: "m_ask", topicId: id, reason: "handoff", at: NOW - 3 * HOUR });
  if (jobId) w.live.linkJob(jobId, id, NOW - 3 * HOUR);
};

test("a placeholder topic whose job the box has deleted is renamed from the message that launched it", async () => {
  await run({ jobs: [], history: launchHistory }, async (w) => {
    handoffTopic(w, "t_gone");
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_gone").title, "Please add the invoice export to the billing page.");
    assert.equal(w.live.topic("t_gone").titleSource, "handoff", "still the box's own title");
  });
});

test("a placeholder topic whose job is still there but has no real title is renamed from the launching message too", async () => {
  await run({ jobs: [untitled("j1")], history: launchHistory }, async (w) => {
    handoffTopic(w, "t_notitle", { jobId: "j1" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_notitle").title, "Please add the invoice export to the billing page.");
  });
});

test("a title the person set on a topic whose job is gone is never touched; nor is a topic with no readable launching message", async () => {
  await run({ jobs: [], history: launchHistory }, async (w) => {
    handoffTopic(w, "t_mine", { title: "Untitled task", source: "user" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_mine").title, "Untitled task");
  });
  await run({ jobs: [], history: () => ({ texts: {}, rows: [] }) }, async (w) => {
    handoffTopic(w, "t_blank");
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_blank").title, "Untitled task", "nothing to rename it to");
  });
});

// ---------- live feedback, phase 2 round 4: the request the launching message started names the hand-off topic ----------

const REQUEST_TITLE = "Billing: CSV invoice export";
const reply = "sent";

test("a placeholder topic whose job is gone is renamed to the title of the request its launching message started, not to the message's first sentence", async () => {
  await run({ jobs: [], history: (a) => (a.op === "texts" ? { texts: { m_ask: reply } } : { rows: [] }), messageRequestTitles: { m_ask: REQUEST_TITLE } }, async (w) => {
    handoffTopic(w, "t_gone");
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_gone").title, REQUEST_TITLE);
    assert.equal(w.live.topic("t_gone").titleSource, "handoff", "still the box's own title");
  });
});

test("a launching message with no request falls back to its first sentence, as before", async () => {
  await run({ jobs: [], history: launchHistory, messageRequestTitles: { m_other: REQUEST_TITLE } }, async (w) => {
    handoffTopic(w, "t_gone");
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_gone").title, "Please add the invoice export to the billing page.");
  });
});

test("a request title that is itself a placeholder is not used: the message's first sentence is", async () => {
  await run({ jobs: [], history: launchHistory, messageRequestTitles: { m_ask: "Untitled task" } }, async (w) => {
    handoffTopic(w, "t_gone");
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_gone").title, "Please add the invoice export to the billing page.");
  });
});

test("a placeholder topic whose job has no title is titled by the request of the message that launched it", async () => {
  const history = (a) => (a.op === "texts" ? { texts: { m_ask: reply } } : humans(["m_ask", NOW - 2 * HOUR, reply])(a));
  await run({ jobs: [untitled("j1")], history, messageRequestTitles: { m_ask: REQUEST_TITLE } }, async (w) => {
    handoffTopic(w, "t_h", { jobId: "j1" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_h").title, REQUEST_TITLE);
  });
});

test("the title order: the request through the child session, then the job's title, then the request through the launching message", async () => {
  const history = humans(["m_ask", NOW - 2 * HOUR, reply]);
  const messageRequestTitles = { m_ask: REQUEST_TITLE };
  await run({ jobs: [job("j1", { title: "Fix the exports", childSessionID: "ses_c1" })], requestTitles: { ses_c1: "Exports lose addresses" }, history, messageRequestTitles }, async (w) => {
    handoffTopic(w, "t_h", { jobId: "j1" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_h").title, "Exports lose addresses", "the child session's request first");
  });
  await run({ jobs: [job("j1", { title: "Fix the exports" })], history, messageRequestTitles }, async (w) => {
    handoffTopic(w, "t_h", { jobId: "j1" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_h").title, "Fix the exports", "the job's own title before the launching message's request");
  });
});

test("a title the person set is never replaced by the launching message's request", async () => {
  await run({ jobs: [], history: launchHistory, messageRequestTitles: { m_ask: REQUEST_TITLE } }, async (w) => {
    handoffTopic(w, "t_mine", { title: "Untitled task", source: "user" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_mine").title, "Untitled task");
  });
});

// ---- a launch made in a turn a program started: no founder message started it ----

const OLD_ASK = "About tracker item #100: try the shared token before asking me for a new one.";
const SCHEDULED_TURN = "Retry the refused handoffs (14 Dec), in this order.";
const PEER_TURN = '[Message from peer agent session "ops"] please start the review round';
/** A launch whose own turn is `turn` (a user message of the chat), with an unrelated human message an hour earlier that the request record and the history both point to. */
const programTurn = (turnId, text, over = {}) => ({
  jobs: [job("j1", { childSessionID: "ses_c1", turnMessageId: turnId, ...over })],
  origins: { [turnId]: text === SCHEDULED_TURN ? "schedule" : "user", m_old: "user" },
  sourceMessages: { ses_c1: "m_old" }, // the tracker fell back to the newest human message: the request's source
  history: (a) => (a.op === "texts" ? { texts: { [turnId]: text } } : humans(["m_old", NOW - 2 * HOUR, OLD_ASK])(a)),
});

for (const [name, turnId, text] of [["a scheduled turn", "m_sched", SCHEDULED_TURN], ["a peer's turn", "m_peer", PEER_TURN]]) {
  test(`${name} that launches work with no topic named makes no topic: not on the request's source, not on the newest human message`, async () => {
    await run({ ...programTurn(turnId, text), ...(turnId === "m_peer" ? { origins: {} } : {}) }, async (w) => {
      assert.equal(await w.engine.floorSweep(), 0);
      assert.deepEqual(w.live.topicsOfThread("ses_chat"), []);
      assert.equal(w.engine.topicOfJob("j1"), null);
      assert.equal(w.live.row("ses_chat", "m_old"), null, "the unrelated message is not made a member");
      assert.equal(w.live.row("ses_chat", turnId), null);
      assert.equal(await w.engine.floorSweep(), 0, "and the next pass leaves it alone too");
      assert.deepEqual(w.live.topicsOfThread("ses_chat"), []);
    });
  });

  test(`${name} that names a topic of its chat joins that topic and still takes no message`, async () => {
    await run({ ...programTurn(turnId, text, { topicId: "t_named" }), ...(turnId === "m_peer" ? { origins: {} } : {}) }, async (w) => {
      w.topic("t_named", { title: "Menu misses round 1", messages: ["m_first"] });
      assert.equal(await w.engine.floorSweep(), 1);
      assert.equal(w.engine.topicOfJob("j1"), "t_named");
      assert.deepEqual(w.live.topicsOfThread("ses_chat").map((t) => t.id), ["t_named"]);
      assert.equal(w.live.row("ses_chat", "m_old"), null);
      assert.equal(w.live.row("ses_chat", turnId), null);
    });
  });
}

test("a scheduled turn's job that continues an earlier job still joins that job's topic", async () => {
  const spec = programTurn("m_sched", SCHEDULED_TURN, { continues: "j0" });
  await run({ ...spec, jobs: [job("j0"), ...spec.jobs] }, async (w) => {
    w.topic("t_earlier", { title: "Earlier round", messages: ["m_first"] });
    w.live.linkJob("j0", "t_earlier", NOW - 3 * HOUR);
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_earlier");
    assert.equal(w.live.row("ses_chat", "m_old"), null);
  });
});

test("a person's turn: the work joins the topic of the message that turn answers, not of an older human message", async () => {
  await run({ jobs: [job("j1", { turnMessageId: "m_person" })], origins: { m_person: "user", m_old: "user" }, history: (a) => (a.op === "texts" ? { texts: { m_person: "now fix the menu round" } } : humans(["m_person", NOW - HOUR - 1000, "now fix the menu round"], ["m_old", NOW - 2 * HOUR, OLD_ASK])(a)) }, async (w) => {
    w.topic("t_person", { messages: ["m_person"] });
    w.topic("t_old", { messages: ["m_old"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_person");
  });
  // and the request's own message still comes first for a person's turn
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", turnMessageId: "m_person" })], origins: { m_person: "user" }, sourceMessages: { ses_c1: "m_request" }, history: (a) => (a.op === "texts" ? { texts: { m_person: "go" } } : {}) }, async (w) => {
    w.topic("t_request", { messages: ["m_request"] });
    w.topic("t_person", { messages: ["m_person"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_request");
  });
  // with the message in no topic there is no topic for the work
  await run({ jobs: [job("j1", { turnMessageId: "m_person" })], origins: { m_person: "user" }, history: (a) => (a.op === "texts" ? { texts: { m_person: "go" } } : {}) }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), null);
    assert.deepEqual(topicsOf(w), []);
  });
});

// ---- a launching message the caller did not name (the request store only guessed "the latest ask") ----
// Two asks typed close together: the request record can carry the other one. A message that is only a guess about the work is not a way to place it.

const GUESSED = { messageId: "m_other", guessed: true };

test("a launch whose request message was only guessed does not join the topic that message is in", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1" })], sourceMessages: { ses_c1: GUESSED }, history: humans(["m_newest", NOW - 3 * HOUR, "the newest ask"]) }, async (w) => {
    w.topic("t_other", { title: "Background processes", messages: ["m_other"] });
    w.topic("t_newest", { messages: ["m_newest"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), null);
    assert.deepEqual(w.live.topicsOfThread("ses_chat").map((t) => t.id).sort(), ["t_newest", "t_other"]);
    assert.equal(w.rec.history.length, 0, "and the newest human message, the same guess, is not read in its place");
  });
});

test("a message a sibling job joined stays no way in for a job that only guessed it; one the caller named still is", async () => {
  const jobs = [job("j_named", { childSessionID: "ses_c1" }), job("j_guess", { childSessionID: "ses_c2", createdAt: NOW - 30 * 60_000 })];
  await run({ jobs, sourceMessages: { ses_c1: { messageId: "m_other", guessed: false }, ses_c2: GUESSED } }, async (w) => {
    w.topic("t_other", { title: "Background processes", messages: ["m_other"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j_named"), "t_other");
    assert.equal(w.engine.topicOfJob("j_guess"), null);
  });
});

test("a launch that names a topic and only guessed its message joins the named topic and does not take the guessed message with it", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", topicId: "t_named" })], sourceMessages: { ses_c1: GUESSED } }, async (w) => {
    w.topic("t_named", { title: "Logo redesign", messages: ["m_first"] });
    assert.equal(await w.engine.floorSweep(), 1);
    assert.equal(w.engine.topicOfJob("j1"), "t_named");
    assert.equal(w.live.row("ses_chat", "m_other"), null, "the guessed message is not made a member of the named topic");
  });
});

test("a guessed request message gives way to the message a person's launching turn answers", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", turnMessageId: "m_turn" })], origins: { m_turn: "user" }, sourceMessages: { ses_c1: GUESSED }, history: (a) => (a.op === "texts" ? { texts: { m_turn: "now fix the menu round" } } : {}) }, async (w) => {
    w.topic("t_other", { messages: ["m_other"] });
    w.topic("t_turn", { messages: ["m_turn"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_turn");
  });
});
