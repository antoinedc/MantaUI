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

test("a named topic of ANOTHER chat's thread (or one that is gone) is ignored: the job is placed by the other rules", async () => {
  await run({ jobs: [job("j1", { topicId: "t_foreign" }), job("j2", { topicId: "t_gone" })], history: humans(["m_ask", NOW - 2 * HOUR, "build it"]) }, async (w) => {
    w.live.createThread({ project: "other", key: "ses_other_chat", liveSessionId: "ses_other_chat", createdBy: "migration" });
    w.live.createTopic({ id: "t_foreign", project: "other", threadKey: "ses_other_chat", title: "Theirs", createdBy: "manta", at: NOW - HOUR });
    await w.engine.floorSweep();
    assert.notEqual(w.engine.topicOfJob("j1"), "t_foreign");
    assert.equal(w.live.topicsOfThread("ses_other_chat").length, 1);
    assert.equal(w.live.jobsOfTopic("t_foreign").length, 0);
    assert.equal(w.live.row("ses_chat", "m_ask").reason, "handoff");
  });
});

test("the launch's message is the user message its turn answered, not the newest human message before the launch", async () => {
  const hist = (a) =>
    a.op === "texts" ? { texts: { m_pizza: "have the still version be without it being sliced" } }
    : a.op === "humansBefore" ? { rows: [{ id: "m_dot", at: NOW - HOUR - 48_000, text: "yeah we'd need another plain dot for the map" }, { id: "m_pizza", at: NOW - HOUR - 96_000, text: "have the still version be without it being sliced" }] }
    : {};
  await run({ jobs: [job("j1", { turnMessageId: "m_pizza" })], history: hist }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.live.row("ses_chat", "m_pizza").topic_id, w.engine.topicOfJob("j1"));
    assert.equal(w.live.row("ses_chat", "m_dot"), null, "the newer message is not the one answered");
  });
});

test("a turn message that is not found falls back to the newest person's message; the request's own message still comes first", async () => {
  const hist = (a) => (a.op === "texts" ? { texts: {} } : humans(["m_person", NOW - 2 * HOUR, "build it"])(a));
  await run({ jobs: [job("j2", { turnMessageId: "m_nowhere", createdAt: NOW - HOUR + 1 })], history: hist }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.live.row("ses_chat", "m_person").reason, "handoff");
    assert.equal(w.live.row("ses_chat", "m_nowhere"), null);
  });
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", turnMessageId: "m_reply" })], sourceMessages: { ses_c1: "m_request" }, history: (a) => (a.op === "texts" ? { texts: { m_reply: "go" } } : {}) }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.live.row("ses_chat", "m_request").topic_id, w.engine.topicOfJob("j1"));
    assert.equal(w.live.row("ses_chat", "m_reply"), null);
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

// ---------- live feedback, phase 1: agent work joins its topic; no "Untitled task" ----------

const untitled = (id, over = {}) => job(id, { title: "", name: `slug-${id}`, prompt: "", ...over });
const topicsOf = (w) => w.live.topicsOfThread("ses_chat");

test("a follow-up round joins the topic of the job it continues, whatever message it came from", async () => {
  let rows = [["m_ask", NOW - 6 * HOUR, "build it"]];
  await run({ jobs: [job("j1", { status: "done", finishedAt: NOW - 3 * HOUR, createdAt: NOW - 5 * HOUR })], history: (a) => humans(...rows)(a) }, async (w) => {
    await w.engine.floorSweep();
    const first = w.engine.topicOfJob("j1");
    assert.ok(first);
    // the person wrote something else in between ("send it to review again"): on its own that message would make a new topic
    rows = [["m_again", NOW - 90 * 60_000, "send it to review again"]];
    Object.assign(w.state.jobs[0], { supersededBy: "j2" });
    w.state.jobs.push(job("j2", { continues: "j1", createdAt: NOW - HOUR }));
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j2"), first);
    assert.equal(topicsOf(w).length, 1);
    assert.equal(w.live.row("ses_chat", "m_again"), null, "no member was made for the follow-up");
  });
});

test("a job on a branch that already has a topic joins that topic; a job on another branch, or on none, does not", async () => {
  let rows = [["m_ask", NOW - 6 * HOUR, "fix the exports"]];
  await run({ jobs: [job("j1", { branch: "multica/fix-exports", createdAt: NOW - 5 * HOUR })], history: (a) => humans(...rows)(a) }, async (w) => {
    await w.engine.floorSweep();
    const topic = w.engine.topicOfJob("j1");
    // each of these answers a later message of the person, which would make a topic of its own without the branch rule
    rows = [["m_later", NOW - 90 * 60_000, "ok, review it"]];
    w.state.jobs.push(job("j2", { branch: "multica/fix-exports", createdAt: NOW - HOUR }));
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j2"), topic, "same branch");
    rows = [["m_other", NOW - 50 * 60_000, "and something else"]];
    w.state.jobs.push(job("j3", { branch: "multica/other", createdAt: NOW - 40 * 60_000 }));
    rows = [["m_none", NOW - 20 * 60_000, "and one more"]];
    w.state.jobs.push(job("j4", { branch: null, createdAt: NOW - 10 * 60_000 }));
    await w.engine.floorSweep();
    assert.notEqual(w.engine.topicOfJob("j3"), topic, "another branch");
    assert.notEqual(w.engine.topicOfJob("j4"), topic, "no branch is no evidence");
  });
});

test("two jobs of one request record share a topic", async () => {
  const jobs = [job("j1", { childSessionID: "ses_c1" }), job("j2", { childSessionID: "ses_c2", createdAt: NOW - 30 * 60_000 })];
  await run({ jobs, sourceMessages: { ses_c1: "m_req", ses_c2: "m_req" } }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), w.engine.topicOfJob("j2"));
    assert.equal(topicsOf(w).length, 1);
  });
});

test("a handoff topic is titled by the request record first, then the job's real title; 'Untitled task' and slugs are never a title", async () => {
  await run({ jobs: [job("j1", { title: "Fix the exports", childSessionID: "ses_c1" })], requestTitles: { ses_c1: "Exports lose addresses" } }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(topicsOf(w)[0].title, "Exports lose addresses");
  });
  const texts = (a) => (a.op === "texts" ? { texts: { m_ask: "Please fix the export of addresses. Thanks." } } : humans(["m_ask", NOW - 2 * HOUR, "x"])(a));
  await run({ jobs: [untitled("j1")], history: texts }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(topicsOf(w)[0].title, "Please fix the export of addresses.", "from the person's message that launched it");
  });
  await run({ jobs: [untitled("j1")] }, async (w) => {
    await w.engine.floorSweep();
    const [t] = topicsOf(w);
    assert.doesNotMatch(t.title, /untitled|^slug-/i);
    assert.equal(t.title, "New topic");
  });
});

test("a topic made before its job had a title is renamed within one sweep when the title lands, and a person's own rename is left alone", async () => {
  await run({ jobs: [untitled("j1")] }, async (w) => {
    await w.engine.floorSweep();
    const [t] = topicsOf(w);
    assert.equal(t.title, "New topic");
    await w.engine.floorSweep();
    assert.equal(w.live.topic(t.id).title, "New topic", "nothing to rename it to yet");
    Object.assign(w.state.jobs[0], { title: "Fix the exports" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic(t.id).title, "Fix the exports");
  });
  await run({ jobs: [untitled("j1")] }, async (w) => {
    await w.engine.floorSweep();
    const [t] = topicsOf(w);
    w.live.setTitle(t.id, "Untitled task", "user");
    Object.assign(w.state.jobs[0], { title: "Fix the exports" });
    await w.engine.floorSweep();
    assert.equal(w.live.topic(t.id).title, "Untitled task", "a title the person set is theirs");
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

test("a placeholder topic whose launching message the join check marked handoff-new is renamed from that message like any other", async () => {
  await run({ jobs: [], history: launchHistory }, async (w) => {
    handoffTopic(w, "t_new");
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_ask", topicId: "t_new", reason: "handoff-new", at: NOW - 3 * HOUR });
    await w.engine.floorSweep();
    assert.equal(w.live.topic("t_new").title, "Please add the invoice export to the billing page.");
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

test("a new hand-off topic whose job has no title is titled by the request of the message that launched it", async () => {
  const history = (a) => (a.op === "texts" ? { texts: { m_ask: reply } } : humans(["m_ask", NOW - 2 * HOUR, reply])(a));
  await run({ jobs: [untitled("j1")], history, messageRequestTitles: { m_ask: REQUEST_TITLE } }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(topicsOf(w)[0].title, REQUEST_TITLE);
  });
});

test("the title order: the request through the child session, then the job's title, then the request through the launching message", async () => {
  const history = humans(["m_ask", NOW - 2 * HOUR, reply]);
  const messageRequestTitles = { m_ask: REQUEST_TITLE };
  await run({ jobs: [job("j1", { title: "Fix the exports", childSessionID: "ses_c1" })], requestTitles: { ses_c1: "Exports lose addresses" }, history, messageRequestTitles }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(topicsOf(w)[0].title, "Exports lose addresses", "the child session's request first");
  });
  await run({ jobs: [job("j1", { title: "Fix the exports" })], history, messageRequestTitles }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(topicsOf(w)[0].title, "Fix the exports", "the job's own title before the launching message's request");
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

test("a person's turn is unchanged: the work goes to the message that turn answers, not to an older human message", async () => {
  await run({ jobs: [job("j1", { turnMessageId: "m_person" })], origins: { m_person: "user", m_old: "user" }, history: (a) => (a.op === "texts" ? { texts: { m_person: "now fix the menu round" } } : humans(["m_person", NOW - HOUR - 1000, "now fix the menu round"], ["m_old", NOW - 2 * HOUR, OLD_ASK])(a)) }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.live.row("ses_chat", "m_person").topic_id, w.engine.topicOfJob("j1"));
    assert.equal(w.live.row("ses_chat", "m_old"), null);
  });
  // and the request's own message still comes first for a person's turn
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", turnMessageId: "m_person" })], origins: { m_person: "user" }, sourceMessages: { ses_c1: "m_request" }, history: (a) => (a.op === "texts" ? { texts: { m_person: "go" } } : {}) }, async (w) => {
    await w.engine.floorSweep();
    assert.equal(w.live.row("ses_chat", "m_request").topic_id, w.engine.topicOfJob("j1"));
    assert.equal(w.live.row("ses_chat", "m_person"), null);
  });
});

// ---------- the hand-off join check ----------

const settle = () => new Promise((r) => setTimeout(r, 30));
/** History for the join tests: the launching message's text is readable, and `humansBefore` finds one message. */
const joinHistory = (messages) => (a) => {
  if (a.op === "humansBefore") return { rows: Object.entries(messages).map(([id, text], i) => ({ id, at: NOW - (3 + i) * HOUR, text })).slice(0, 1) };
  if (a.op === "texts") return { texts: Object.fromEntries(a.ids.map((id) => [id, messages[id] ?? ""])) };
  return {};
};
/** A check that waits until the test lets it answer. */
const heldCheck = () => {
  const gate = { release: null, calls: 0 };
  const p = new Promise((r) => (gate.release = r));
  gate.fn = async () => {
    gate.calls++;
    return p;
  };
  return gate;
};

test("join check: unplaced hand-off work joins the open topic the model names — in the next pass, not inside the sweep — and nothing new is made", async () => {
  await run({ jobs: [job("j1", { title: "Drop the URL field" })], history: joinHistory({ m_ask: "the review flagged the URL field too, drop it" }), joinCheck: async () => "t_plugin" }, async (w) => {
    w.topic("t_plugin", { title: "Claude plugin 2.0.2 review flags", messages: ["m_old"] });
    assert.equal(await w.engine.floorSweep(), 0, "the sweep starts the check and moves on");
    assert.equal(w.engine.topicOfJob("j1"), null);
    await settle();
    assert.equal(await w.engine.floorSweep(), 1);
    assert.equal(w.engine.topicOfJob("j1"), "t_plugin");
    assert.deepEqual(w.live.row("ses_chat", "m_ask").topic_id, "t_plugin");
    assert.equal(w.live.row("ses_chat", "m_ask").reason, "handoff-joined");
    assert.deepEqual({ ...w.live.jobSource("j1") }, { session_id: "ses_chat", message_id: "m_ask" });
    assert.deepEqual(w.live.topicsOfThread("ses_chat").map((t) => t.id), ["t_plugin"]);
    assert.equal(w.live.topic("t_plugin").title, "Claude plugin 2.0.2 review flags", "title untouched");
    assert.equal(w.rec.join.length, 1);
    assert.match(w.rec.join[0].instruction, /t_plugin \| Claude plugin 2\.0\.2 review flags/);
    assert.match(w.rec.join[0].instruction, /drop it/);
  });
});

test("join check: a held check does not hold the sweep back (other work is placed in the same pass)", async () => {
  const gate = heldCheck();
  const jobs = [job("j_wait", { childSessionID: "ses_c1" }), job("j_known", { childSessionID: "ses_c2" })];
  await run({ jobs, sourceMessages: { ses_c1: "m_new", ses_c2: "m_in" }, history: joinHistory({ m_new: "something", m_in: "other" }), joinCheck: gate.fn }, async (w) => {
    w.topic("t_a", { title: "Open one", messages: ["m_in"] });
    const t0 = Date.now();
    assert.equal(await w.engine.floorSweep(), 1, "the job whose message is already in a topic is placed at once");
    assert.ok(Date.now() - t0 < 1000);
    await settle();
    assert.equal(gate.calls, 1);
    assert.equal(w.engine.topicOfJob("j_known"), "t_a");
    assert.equal(w.engine.topicOfJob("j_wait"), null);
    gate.release("new");
  });
});

test("join check: one check per launching message, however many jobs it started; they land together", async () => {
  const jobs = [job("j1"), job("j2", { createdAt: NOW - 30 * 60_000 })];
  await run({ jobs, history: joinHistory({ m_ask: "keep going on the review" }), joinCheck: async () => "t_a" }, async (w) => {
    w.topic("t_a", { title: "Review", messages: ["m_old"] });
    await w.engine.floorSweep();
    await settle();
    await w.engine.floorSweep();
    assert.equal(w.rec.join.length, 1);
    assert.equal(w.engine.topicOfJob("j1"), "t_a");
    assert.equal(w.engine.topicOfJob("j2"), "t_a");
    assert.equal(w.live.topicsOfThread("ses_chat").length, 1);
  });
});

test("join check: at most two checks run at once; the others wait for a free place", async () => {
  const gate = heldCheck();
  const jobs = ["a", "b", "c"].map((x) => job(`j_${x}`, { childSessionID: `ses_${x}` }));
  const sourceMessages = { ses_a: "m_a", ses_b: "m_b", ses_c: "m_c" };
  await run({ jobs, sourceMessages, history: joinHistory({ m_a: "a", m_b: "b", m_c: "c" }), joinCheck: gate.fn }, async (w) => {
    w.topic("t_a", { messages: ["m_old"] });
    await w.engine.floorSweep();
    await settle();
    assert.equal(gate.calls, 2);
    gate.release("new");
    await settle();
    await w.engine.floorSweep();
    await settle();
    assert.equal(gate.calls, 3, "the third starts once a place is free");
    await w.engine.floorSweep();
    assert.equal(w.live.topicsOfThread("ses_chat").filter((t) => t.createdBy === "handoff").length, 3);
  });
});

test("join check: 'new' makes a topic as today, marked handoff-new; a check that fails, times out, or answers something unreadable makes one marked handoff and logs why", async () => {
  const cases = [
    ["new", "handoff-new", null],
    ["t_not_listed", "handoff", /couldn't be read/],
    ["t_a and t_b", "handoff", /couldn't be read/],
    [async () => { throw new Error("background budget"); }, "handoff", /background budget/],
    [() => new Promise(() => {}), "handoff", /no answer within/],
  ];
  for (const [answer, reason, log] of cases) {
    await run({ jobs: [job("j1", { title: "Add yearly billing" })], history: joinHistory({ m_ask: "add a yearly billing option" }), joinCheck: typeof answer === "function" ? answer : async () => answer, joinTimeoutMs: 50 }, async (w) => {
      w.topic("t_a", { title: "Plugin review", messages: ["m_old"] });
      await w.engine.floorSweep();
      await new Promise((r) => setTimeout(r, 100));
      await w.engine.floorSweep();
      const t = w.live.topicsOfThread("ses_chat").find((x) => x.createdBy === "handoff");
      assert.ok(t, `a new topic for ${String(answer)}`);
      assert.equal(w.live.row("ses_chat", "m_ask").reason, reason);
      assert.equal(w.engine.topicOfJob("j1"), t.id);
      if (log) assert.ok(w.rec.logs.some((l) => log.test(l)), `logged: ${w.rec.logs.join(" / ")}`);
    });
  }
});

test("join check: with no open topic no call is made; a done topic is not offered, and one that is done by the time the answer lands is refused", async () => {
  await run({ jobs: [job("j1")], history: joinHistory({ m_ask: "go" }), joinCheck: async () => "t_done" }, async (w) => {
    w.topic("t_done", { title: "Finished earlier", messages: ["m_old"], doneAt: NOW - HOUR });
    await w.engine.floorSweep();
    await settle();
    await w.engine.floorSweep();
    assert.equal(w.rec.join.length, 0, "nothing open: no model call");
    assert.equal(w.live.topicsOfThread("ses_chat").filter((t) => t.createdBy === "handoff").length, 1);
  });
  const gate = heldCheck();
  await run({ jobs: [job("j1")], history: joinHistory({ m_ask: "go" }), joinCheck: gate.fn }, async (w) => {
    w.topic("t_a", { title: "Open when asked", messages: ["m_old"] });
    await w.engine.floorSweep();
    await settle();
    assert.match(w.rec.join[0].instruction, /t_a/);
    w.live.setDone({ id: "t_a", at: NOW, kind: "done" });
    gate.release("t_a");
    await settle();
    await w.engine.floorSweep();
    assert.notEqual(w.engine.topicOfJob("j1"), "t_a", "never joins a topic that closed while the model thought");
    assert.equal(w.live.row("ses_chat", "m_ask").reason, "handoff");
  });
});

test("join check: if the message got a row while the model thought (the person moved it), the answer is not applied", async () => {
  const gate = heldCheck();
  await run({ jobs: [job("j1")], history: joinHistory({ m_ask: "go" }), joinCheck: gate.fn }, async (w) => {
    w.topic("t_a", { title: "A", messages: ["m_old"] });
    w.topic("t_b", { title: "B", messages: ["m_old2"] });
    await w.engine.floorSweep();
    await settle();
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_ask", topicId: "t_b", reason: "moved" });
    gate.release("t_a");
    await settle();
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_b");
    assert.equal(w.live.row("ses_chat", "m_ask").reason, "moved");
  });
});

test("join check: the existing rules come first — a message already in a topic, a continued job, a source conversation — and none of them asks the model", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1" })], sourceMessages: { ses_c1: "m_in" }, history: joinHistory({ m_in: "x" }), joinCheck: async () => "t_b" }, async (w) => {
    w.topic("t_a", { messages: ["m_in"] });
    w.topic("t_b", { messages: ["m_other"] });
    await w.engine.floorSweep();
    assert.equal(w.engine.topicOfJob("j1"), "t_a");
    assert.equal(w.rec.join.length, 0);
    assert.deepEqual({ ...w.live.jobSource("j1") }, { session_id: "ses_chat", message_id: "m_in" }, "the placement records its launching message");
  });
});

test("join check: a launching message typed in an EARLIER part of the hand-off chain is read from that part, and the work is placed on it", async () => {
  // the request names the message AND the session it lives in; the job's parent (the live chat) is a later part that has never seen it
  const history = (a) => {
    if (a.op === "texts") return { texts: a.sessionId === "ses_part1" ? { m_ask: "the review flagged the URL field too, drop it" } : {} };
    return {};
  };
  await run({ successors: { ses_part1: "ses_chat" }, jobs: [job("j1", { childSessionID: "ses_c1", title: "Drop the URL field" })], sourceMessages: { ses_c1: { messageId: "m_ask", sessionId: "ses_part1" } }, history, joinCheck: async () => "t_plugin" }, async (w) => {
    w.topic("t_plugin", { title: "Claude plugin 2.0.2 review flags", messages: ["m_old"] });
    await w.engine.floorSweep();
    await settle();
    assert.equal(w.rec.join.length, 1, "the check ran: the message text was found");
    assert.match(w.rec.join[0].instruction, /drop it/);
    assert.equal(await w.engine.floorSweep(), 1);
    assert.equal(w.engine.topicOfJob("j1"), "t_plugin");
    assert.equal(w.live.row("ses_part1", "m_ask").topic_id, "t_plugin", "the row is where the message lives");
    assert.equal(w.live.row("ses_chat", "m_ask"), null);
    assert.deepEqual({ ...w.live.jobSource("j1") }, { session_id: "ses_part1", message_id: "m_ask" });
  });
});

test("join check: a request session that is not part of this project chat is ignored — the message is paired with the job's parent, so the work is still placed", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1" })], sourceMessages: { ses_c1: { messageId: "m_ask", sessionId: "ses_elsewhere" } }, history: joinHistory({ m_ask: "keep going on the review" }), joinCheck: async () => "new" }, async (w) => {
    w.topic("t_a", { messages: ["m_old"] });
    await w.engine.floorSweep();
    await settle();
    await w.engine.floorSweep();
    assert.equal(w.live.row("ses_chat", "m_ask").reason, "handoff-new");
    assert.equal(w.live.row("ses_elsewhere", "m_ask"), null);
    assert.ok(w.engine.topicOfJob("j1"));
    assert.equal(await w.engine.floorSweep(), 0, "placed for good: not tried again");
  });
});

test("join check: a message the request names with no session of its own is read from the job's parent, as before", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1" })], sourceMessages: { ses_c1: "m_ask" }, history: joinHistory({ m_ask: "keep going on the review" }), joinCheck: async () => "new" }, async (w) => {
    w.topic("t_a", { messages: ["m_old"] });
    await w.engine.floorSweep();
    await settle();
    assert.equal(w.rec.join.length, 1);
    await w.engine.floorSweep();
    assert.equal(w.live.row("ses_chat", "m_ask").reason, "handoff-new");
  });
});

// A launch the CALLER did not name a message for (the intake took "the latest ask", `guessed`) can carry a message that is a different ask than the one the work
// ran for: two asks typed close together, a title about one and a message about the other. Such a message is not the work's own words, and it is not a way to
// place the work either: the check reads the job's own brief, its answer applies to that job alone, and the message's row (or lack of one) never joins the job to a topic.
const GUESSED = { messageId: "m_other", sessionId: "ses_chat", guessed: true };
const BRIEF = "Stop duplicate places showing up in one reel: compare the pairs and keep one.";
const brief = (extra = "") => `${BRIEF}${extra}\n\n---\nProject brief the server appended: never shown to the check.`;
const sweepTwice = async (w) => {
  await w.engine.floorSweep();
  await settle();
  await w.engine.floorSweep();
};

test("join check: a guessed launching message is not what the check reads — it is shown the job's own brief (without the project brief the server appends) and the request title", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", prompt: brief() })], sourceMessages: { ses_c1: GUESSED }, requestTitles: { ses_c1: "Duplicate places in a reel" }, history: joinHistory({ m_other: "also map out the background processes" }), joinCheck: async () => "t_a" }, async (w) => {
    w.topic("t_a", { title: "Duplicate places", messages: ["m_old"] });
    await w.engine.floorSweep();
    await settle();
    assert.equal(w.rec.join.length, 1);
    const asked = w.rec.join[0].instruction;
    assert.match(asked, /Stop duplicate places showing up in one reel/);
    assert.doesNotMatch(asked, /background processes/, "the other ask is never shown as the work's own words");
    assert.doesNotMatch(asked, /Project brief the server appended/);
    assert.match(asked, /Title of the request: Duplicate places in a reel/);
    assert.equal(await w.engine.floorSweep(), 1);
    assert.equal(w.engine.topicOfJob("j1"), "t_a");
    assert.equal(w.live.row("ses_chat", "m_other"), null, "the guessed message is not put in the topic the work joined");
    assert.equal(w.live.jobSource("j1"), null, "and the job does not follow it if the person moves it");
    assert.equal(w.rec.history.filter((h) => h.op === "texts").length, 0, "the message was never read");
  });
});

test("join check: a confirmed launching message is still what the check reads, even when the job has a brief — and it places the work as before", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", prompt: brief() })], sourceMessages: { ses_c1: { messageId: "m_ask", sessionId: "ses_chat", guessed: false } }, history: joinHistory({ m_ask: "the review flagged the URL field too, drop it" }), joinCheck: async () => "t_a" }, async (w) => {
    w.topic("t_a", { title: "Review", messages: ["m_old"] });
    await sweepTwice(w);
    assert.match(w.rec.join[0].instruction, /drop it/);
    assert.doesNotMatch(w.rec.join[0].instruction, /Stop duplicate places/);
    assert.equal(w.live.row("ses_chat", "m_ask").topic_id, "t_a");
    assert.deepEqual({ ...w.live.jobSource("j1") }, { session_id: "ses_chat", message_id: "m_ask" });
  });
});

test("join check: a guessed message and a job with no brief to show — nothing is asked (the message is not shown instead); the work gets a topic of its own", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", prompt: "" })], sourceMessages: { ses_c1: GUESSED }, history: joinHistory({ m_other: "keep going on the review" }), joinCheck: async () => "t_a" }, async (w) => {
    w.topic("t_a", { title: "Review", messages: ["m_old"] });
    await sweepTwice(w);
    assert.equal(w.rec.join.length, 0);
    assert.notEqual(w.engine.topicOfJob("j1"), "t_a");
    assert.ok(w.engine.topicOfJob("j1"));
  });
});

test("join check: two jobs that guessed the same message are each judged on their own brief — one joins a topic, the other (answered 'new') does NOT follow it there through the shared message", async () => {
  const jobs = [job("j_reel", { childSessionID: "ses_c1", prompt: brief(" First job.") }), job("j_proc", { childSessionID: "ses_c2", createdAt: NOW - 30 * 60_000, prompt: "Map every background process the box runs." })];
  await run({ jobs, sourceMessages: { ses_c1: GUESSED, ses_c2: GUESSED }, history: joinHistory({ m_other: "also map out the background processes" }), joinCheck: async (a) => (/Map every background/.test(a.instruction) ? "new" : "t_reel") }, async (w) => {
    w.topic("t_reel", { title: "Duplicate places", messages: ["m_old"] });
    await sweepTwice(w);
    assert.equal(w.rec.join.length, 2, "one check per job");
    assert.ok(w.rec.join.some((c) => /First job\./.test(c.instruction) && !/Map every background/.test(c.instruction)));
    assert.ok(w.rec.join.some((c) => /Map every background/.test(c.instruction) && !/First job\./.test(c.instruction)));
    assert.equal(w.engine.topicOfJob("j_reel"), "t_reel");
    const proc = w.engine.topicOfJob("j_proc");
    assert.ok(proc && proc !== "t_reel", "the job the model said 'new' for has a topic of its own");
    assert.equal(w.live.row("ses_chat", "m_other"), null, "the guessed message is in no topic: not the other job's, and not the one made for the job that was told 'new' (it is not that job's ask either)");
    assert.deepEqual(w.live.membersOfTopic(proc), []);
  });
});

test("join check: the order of the two guessed jobs does not matter — the 'new' job placed first does not take the message, and the other still joins by its own check", async () => {
  const jobs = [job("j_proc", { childSessionID: "ses_c2", createdAt: NOW - 90 * 60_000, prompt: "Map every background process the box runs." }), job("j_reel", { childSessionID: "ses_c1", prompt: brief() })];
  await run({ jobs, sourceMessages: { ses_c1: GUESSED, ses_c2: GUESSED }, history: joinHistory({ m_other: "also map out the background processes" }), joinCheck: async (a) => (/Map every background/.test(a.instruction) ? "new" : "t_reel") }, async (w) => {
    w.topic("t_reel", { title: "Duplicate places", messages: ["m_old"] });
    await sweepTwice(w);
    assert.equal(w.engine.topicOfJob("j_reel"), "t_reel");
    assert.notEqual(w.engine.topicOfJob("j_proc"), "t_reel");
    assert.equal(w.live.row("ses_chat", "m_other"), null);
  });
});

test("join check: a guessed message that already sits in a topic does not put the work there — the check still runs, and without a join the work gets a topic of its own (the message stays where it is)", async () => {
  for (const [answer, label] of [["new", "the model says new"], [async () => { throw new Error("background budget"); }, "the check fails"]]) {
    await run({ jobs: [job("j1", { childSessionID: "ses_c1", prompt: brief() })], sourceMessages: { ses_c1: GUESSED }, history: joinHistory({ m_other: "also map out the background processes" }), joinCheck: typeof answer === "function" ? answer : async () => answer }, async (w) => {
      w.topic("t_other", { title: "Background processes", messages: ["m_other"] });
      await sweepTwice(w);
      assert.equal(w.rec.join.length, 1, `${label}: the message having a row does not skip the check`);
      const own = w.engine.topicOfJob("j1");
      assert.ok(own && own !== "t_other", `${label}: not the message's topic`);
      assert.equal(w.live.row("ses_chat", "m_other").topic_id, "t_other");
      assert.deepEqual(w.live.membersOfTopic(own), [], "a topic of its own, without the guessed message");
      assert.equal(w.live.jobSource("j1"), null);
    });
  }
});

test("join check: a guessed message already in a topic — the model may still name another open topic for the work, and the message stays where it is", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", prompt: brief() })], sourceMessages: { ses_c1: GUESSED }, history: joinHistory({ m_other: "x" }), joinCheck: async () => "t_reel" }, async (w) => {
    w.topic("t_other", { title: "Background processes", messages: ["m_other"] });
    w.topic("t_reel", { title: "Duplicate places", messages: ["m_old"] });
    await sweepTwice(w);
    assert.equal(w.engine.topicOfJob("j1"), "t_reel");
    assert.equal(w.live.row("ses_chat", "m_other").topic_id, "t_other");
  });
});

test("join check: a guessed message whose topic is the right one is found by the check like any other open topic (it is offered, not assumed)", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", prompt: "Add the yearly billing option." })], sourceMessages: { ses_c1: GUESSED }, history: joinHistory({ m_other: "add yearly billing" }), joinCheck: async () => "t_billing" }, async (w) => {
    w.topic("t_billing", { title: "Yearly billing", messages: ["m_other"] });
    await sweepTwice(w);
    assert.match(w.rec.join[0].instruction, /t_billing \| Yearly billing/);
    assert.equal(w.engine.topicOfJob("j1"), "t_billing");
  });
});

test("a guessed launching message already in a topic does not place the work there even when no check can run (no check dependency): the work gets a topic of its own", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", prompt: brief() })], sourceMessages: { ses_c1: GUESSED }, history: joinHistory({ m_other: "also map out the background processes" }) }, async (w) => {
    w.topic("t_other", { title: "Background processes", messages: ["m_other"] });
    assert.equal(await w.engine.floorSweep(), 1);
    const own = w.engine.topicOfJob("j1");
    assert.ok(own && own !== "t_other", "not the topic the guessed message sits in");
    assert.equal(w.live.row("ses_chat", "m_other").topic_id, "t_other", "the message stays where it is");
    assert.deepEqual(w.live.membersOfTopic(own), [], "a topic of its own, without the guessed message");
    assert.equal(w.live.jobSource("j1"), null);
  });
});

test("a guessed launching message with no row and no check is not made a member of the work's topic, and a second job that guessed it does not follow the first into that topic", async () => {
  const jobs = [job("j1", { childSessionID: "ses_c1", prompt: brief() }), job("j2", { childSessionID: "ses_c2", createdAt: NOW - 30 * 60_000, prompt: "Map every background process the box runs." })];
  await run({ jobs, sourceMessages: { ses_c1: GUESSED, ses_c2: GUESSED }, history: joinHistory({ m_other: "also map out the background processes" }) }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 2);
    const [a, b] = [w.engine.topicOfJob("j1"), w.engine.topicOfJob("j2")];
    assert.ok(a && b && a !== b, "each job has a topic of its own");
    assert.equal(w.live.row("ses_chat", "m_other"), null, "the guessed message is in neither");
    assert.deepEqual(w.live.membersOfTopic(a), []);
  });
});

test("a guessed launching message is never the work's topic title either: with no usable title of its own the topic waits for the job's real title", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", title: "Untitled task", prompt: brief() })], sourceMessages: { ses_c1: GUESSED }, history: joinHistory({ m_other: "Also map out the background processes." }) }, async (w) => {
    await w.engine.floorSweep();
    const own = w.engine.topicOfJob("j1");
    assert.ok(own);
    assert.equal(w.live.topic(own).title, "New topic", "not the first sentence of the guessed message");
    assert.equal(w.rec.history.filter((h) => h.op === "texts").length, 0, "the message was never read");
  });
});

test("a guessed launching message and a topic the launch NAMED: the work joins the named topic and the guessed message is not made a member of it", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", topicId: "t_named", prompt: brief() })], sourceMessages: { ses_c1: GUESSED }, history: joinHistory({ m_other: "also map out the background processes" }), joinCheck: async () => "new" }, async (w) => {
    w.topic("t_named", { title: "Duplicate places", messages: ["m_old"] });
    assert.equal(await w.engine.floorSweep(), 1);
    assert.equal(w.engine.topicOfJob("j1"), "t_named");
    assert.equal(w.live.row("ses_chat", "m_other"), null);
    assert.equal(w.live.jobSource("j1"), null);
    assert.equal(w.rec.join.length, 0, "a named topic comes before the check");
  });
});

test("a guessed request source gives way to the message a person's launching turn answers: the work is placed on that message, and the guessed one gets no row", async () => {
  await run({ jobs: [job("j1", { childSessionID: "ses_c1", turnMessageId: "m_turn", prompt: brief() })], origins: { m_turn: "user" }, sourceMessages: { ses_c1: GUESSED }, history: (a) => (a.op === "texts" ? { texts: { m_turn: "Stop duplicate places in a reel." } } : {}) }, async (w) => {
    assert.equal(await w.engine.floorSweep(), 1);
    const own = w.engine.topicOfJob("j1");
    assert.equal(w.live.row("ses_chat", "m_turn").topic_id, own);
    assert.equal(w.live.row("ses_chat", "m_other"), null);
  });
});

test("join check: a box with no check dependency places work exactly as before", async () => {
  await run({ jobs: [job("j1")], history: joinHistory({ m_ask: "go" }) }, async (w) => {
    w.topic("t_a", { messages: ["m_old"] });
    assert.equal(await w.engine.floorSweep(), 1);
    assert.equal(w.live.row("ses_chat", "m_ask").reason, "handoff");
  });
});
