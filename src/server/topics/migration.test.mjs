import { test } from "node:test";
import assert from "node:assert/strict";
import { TopicStoreError } from "./store.mjs";
import { createTopicPlanner } from "./migration.mjs";
import { AGENT_HOME, DAY, LEAD_HOME, makeWorld, NOW, reply, request } from "./testKit.mjs";
import { ANSWER_VERSION, contentHashOf, sha } from "./unitPlan.mjs";

const T = (days) => NOW - days * DAY;
const sess = (id, directory, over = {}) => ({ id, directory, title: id, createdAt: T(30), updatedAt: T(1), ...over });
const user = (session, id, at, text) => [session, id, at, "user", text];
const answer = (session, id, at, text) => [session, id, at, "assistant", text];
const ENVIE = "/w/envie";
const PROJECTS = { [ENVIE]: "envie", "/w/ronda": "ronda", "/w/leasebot": "leasebot" };

const sorted = (p) => p?.topics?.map((t) => t.title);

test("every kind of conversation gets exactly one disposition, and a handoff chain is one unit", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [
      sess("ses_chat", ENVIE, { title: "Envie chat" }),
      sess("ses_c1", "/w/ronda", { title: "Ronda part one" }),
      sess("ses_c2", "/w/ronda", { title: "Ronda part two" }),
      sess("ses_job", ENVIE, { createdAt: T(3), updatedAt: T(3), parentId: "ses_chat" }),
      sess("ses_job_old", ENVIE, { createdAt: T(8), updatedAt: T(8) }),
      sess("ses_sub", ENVIE, { createdAt: T(2), updatedAt: T(2), parentId: "ses_chat", title: "explore" }),
      sess("ses_routine", ENVIE, { title: "Daily pulse" }),
      sess("ses_agent", AGENT_HOME, { title: "Dev conversation" }),
      sess("ses_empty", ENVIE, { title: "Nothing here" }),
      sess("ses_plain", "/some/plain/folder", { title: "Plain folder chat" }),
      sess("ses_internal", ENVIE, { agent: "title" }),
    ],
    messages: [
      user("ses_chat", "m1", T(5), "hello"),
      user("ses_chat", "m2", T(4), "next ask"),
      user("ses_c1", "c1m1", T(9), "start ronda work"),
      user("ses_c2", "c2m1", T(8), "continue ronda work"),
      user("ses_job", "j1", T(3), "job prompt"),
      user("ses_job_old", "j2", T(8), "old job prompt"),
      user("ses_sub", "s1", T(2), "sub prompt"),
      user("ses_routine", "r1", T(1), "routine prompt"),
      user("ses_agent", "a1", T(1), "agent chat"),
      user("ses_plain", "p1", T(1), "plain"),
      user("ses_internal", "i1", T(1), "title me"),
    ],
    successors: { ses_c1: "ses_c2" },
    jobs: [
      { id: "jobA", childSessionID: "ses_job", parentSessionID: "ses_chat", status: "done", createdAt: T(3), finishedAt: T(3) + 1000, project: { slug: "envie" } },
      { id: "jobOld", childSessionID: "ses_job_old", parentSessionID: "ses_gone", status: "done", createdAt: T(8), finishedAt: T(8) + 1000 },
    ],
    routineRuns: [{ id: "run1", sessionID: "ses_routine", routineName: "Daily pulse", queuedAt: T(1), startedAt: T(1) }],
  });
  try {
    const report = await w.run();
    const runId = report.run.runId;
    const byRoot = (root) => w.unit(runId, root);
    assert.equal(byRoot("ses_chat").disposition, "sorted");
    assert.deepEqual(byRoot("ses_c1").sessions, ["ses_c1", "ses_c2"], "a handoff chain is one unit");
    assert.equal(byRoot("ses_c1").disposition, "sorted");
    assert.equal(byRoot("ses_c2"), null, "the later part is not a unit of its own");
    assert.equal(byRoot("ses_job").disposition, "attached");
    assert.equal(byRoot("ses_job_old").disposition, "unattached", "a job whose starter is gone has nowhere to go, and says why");
    assert.match(byRoot("ses_job_old").reason, /starter/);
    assert.equal(byRoot("ses_sub").disposition, "attached", "a subagent found through its parent session and its start time");
    assert.equal(byRoot("ses_routine").disposition, "staysWithRoutine");
    assert.equal(byRoot("ses_agent").disposition, "leftAsIs");
    assert.match(byRoot("ses_agent").reason, /specialist/);
    assert.equal(byRoot("ses_empty").disposition, "nothing");
    assert.equal(byRoot("ses_plain").disposition, "leftAsIs");
    assert.equal(byRoot("ses_internal").disposition, "nothing");
    // exactly one disposition per unit, and the totals add up
    const units = w.store.unitsOfRun(runId).filter((u) => !u.unitKey.startsWith("thread:"));
    assert.ok(units.every((u) => u.state === "planned" && typeof u.plan.disposition === "string"));
    assert.equal(report.plan.totals.units, units.length);
    assert.equal(Object.values(report.plan.totals.byDisposition).reduce((a, b) => a + b, 0), units.length);
  } finally {
    w.done();
  }
});

test("work started from a routine run stays with its routine; work started by one of Manta's own conversations says so", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_routine", ENVIE, { title: "Daily pulse" }), sess("ses_sub", ENVIE, { parentId: "ses_routine" }), sess("ses_tracker", ENVIE, { title: "Tracker", agent: "title" }), sess("ses_tjob", ENVIE)],
    messages: [user("ses_routine", "r1", T(1), "routine prompt"), user("ses_sub", "s1", T(1), "sub"), user("ses_tracker", "t1", T(1), "tracker"), user("ses_tjob", "j1", T(1), "job")],
    routineRuns: [{ id: "run1", sessionID: "ses_routine", queuedAt: T(1), startedAt: T(1) }],
    jobs: [{ id: "tj", childSessionID: "ses_tjob", parentSessionID: "ses_tracker", status: "done", createdAt: T(1), finishedAt: T(1) + 5, project: { slug: "envie" } }],
  });
  try {
    const id = (await w.run()).run.runId;
    assert.equal(w.unit(id, "ses_sub").disposition, "staysWithRoutine");
    assert.match(w.unit(id, "ses_sub").reason, /routine/);
    const j = w.unit(id, "ses_tjob");
    assert.equal(j.disposition, "unattached");
    assert.match(j.reason, /tracker/);
  } finally {
    w.done();
  }
});

test("a job is attached to the topic of the message that launched it: the request record first, else its starter and start time", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_chat", ENVIE), sess("ses_j1", ENVIE, { createdAt: T(5) }), sess("ses_j2", ENVIE, { createdAt: T(2) }), sess("ses_j3", ENVIE, { createdAt: T(9) })],
    messages: [
      user("ses_chat", "m1", T(6), "Fix the login page"),
      user("ses_chat", "m2", T(5.5), "and make the button blue"),
      user("ses_chat", "m3", T(4), "second subject: pricing table is wrong"),
      user("ses_chat", "m4", T(3.5), "also check the footer"),
      ...Array.from({ length: 8 }, (_, i) => user("ses_chat", `f${i + 1}`, T(3.4 - i * 0.1), `a follow-up about the pricing table, number ${i + 1}`)),
      user("ses_j1", "x1", T(5), "do it"),
    ],
    writer: async () => reply([["Fix login", ["m1", "m2"]], ["Fix pricing", ["m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11", "m12"]]]),
    requests: [request("req1", "ses_chat", "m1", { title: "Fix login", commits: ["c1"], childSessions: ["ses_j1"] }), request("req3", "ses_chat", "m3", { title: "Fix pricing" })],
    jobs: [
      { id: "j1", childSessionID: "ses_j1", parentSessionID: "ses_chat", status: "done", createdAt: T(5), finishedAt: T(4.9) },
      { id: "j2", childSessionID: "ses_j2", parentSessionID: "ses_chat", status: "running", createdAt: T(2) },
      { id: "j3", childSessionID: "ses_j3", parentSessionID: "ses_chat", status: "done", createdAt: T(9), finishedAt: T(9) + 1 },
    ],
  });
  try {
    const report = await w.run();
    const chat = w.unit(report.run.runId, "ses_chat");
    const [login, pricing] = chat.topics;
    assert.deepEqual([login.title, pricing.title], ["Fix login", "Fix pricing"]);
    assert.deepEqual(login.work.map((x) => [x.sessionId, x.via]), [["ses_j1", "request"]]);
    assert.deepEqual(pricing.work.map((x) => [x.sessionId, x.via]), [["ses_j2", "parent+time"]], "the running job started after the last message, which belongs to the pricing topic");
    assert.equal(pricing.status, "inProgress");
    assert.deepEqual(chat.unattached.map((x) => [x.sessionId, x.reason]), [["ses_j3", "no message of a person before it started"]]);
    assert.equal(w.unit(report.run.runId, "ses_j1").topicId, login.id);
    assert.equal(w.unit(report.run.runId, "ses_j2").topicId, pricing.id);
    assert.equal(w.unit(report.run.runId, "ses_j3").disposition, "unattached");
    assert.equal(w.unit(report.run.runId, "ses_j3").reason, "no message of a person before it started");
  } finally {
    w.done();
  }
});

test("a conversation in Manta's own folder goes to the project of the work it started: one project, several (split), or none (left as it is)", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    writer: async () => reply([["Move the Envie flow", ["m1"]], ["Ronda pricing page", ["m2", "m3"]]], ["m4"]),
    sessions: [sess("ses_one", LEAD_HOME, { title: "Moving Envie" }), sess("ses_many", LEAD_HOME, { title: "Many projects" }), sess("ses_none", LEAD_HOME, { title: "Just talking" }), sess("ses_j1", ENVIE), sess("ses_j2", "/w/ronda")],
    messages: [
      user("ses_one", "o1", T(5), "move envie"),
      user("ses_one", "o2", T(4), "check the move"),
      user("ses_many", "a1", T(9), "do the envie thing"),
      user("ses_many", "a2", T(8), "now ronda"),
      user("ses_many", "a3", T(7), "and some chat"),
      user("ses_many", "a4", T(6), "more chat"),
      user("ses_none", "n1", T(2), "hi"),
    ],
    jobs: [
      { id: "j1", childSessionID: "ses_j1", parentSessionID: "ses_one", status: "done", createdAt: T(4.5), finishedAt: T(4.4), project: { slug: "envie" } },
      { id: "j2", childSessionID: "ses_j2", parentSessionID: "ses_many", status: "done", createdAt: T(8.5), finishedAt: T(8.4), project: { slug: "ronda" } },
    ],
    requests: [
      { ...request("rq1", "ses_many", "a1", { title: "Envie thing", project: "envie" }) },
      { ...request("rq2", "ses_many", "a2", { title: "Ronda thing", project: "ronda", childSessions: ["ses_j2"] }) },
      { ...request("rq0", "ses_none", "n1", { title: "Outside any project", project: "box-26f8567f25" }) },
    ],
  });
  try {
    const report = await w.run();
    const id = report.run.runId;
    const one = w.unit(id, "ses_one");
    assert.equal(one.project, "envie");
    assert.equal(one.disposition, "sorted");
    assert.ok(one.topics.every((t) => t.project === "envie"));
    const many = w.unit(id, "ses_many");
    assert.deepEqual(many.topics.map((t) => [t.title, t.titleSource, t.project]).sort(), [["Move the Envie flow", "generated", "envie"], ["Ronda pricing page", "generated", "ronda"]], "the model's topics, each in the project its messages point to, titled by the model (never by a request record)");
    assert.deepEqual(many.plainChat, ["a4"]);
    assert.equal(w.calls.writer, 1, "the one conversation of several projects asked the model; the single-project one of two messages did not");
    assert.equal(many.byRecords, undefined, "no placement from the records alone any more");
    assert.equal(w.unit(id, "ses_none").disposition, "leftAsIs");
    assert.match(w.unit(id, "ses_none").reason, /no project work/);
    // a conversation of Manta's own is never the project's chat
    assert.equal(w.store.unitsOfRun(id).filter((u) => u.unitKey.startsWith("thread:")).length, 0);
  } finally {
    w.done();
  }
});

test("a plain folder is left as it is; the project lookup is asked and nothing else", async () => {
  const w = await makeWorld({ projects: PROJECTS, sessions: [sess("ses_a", "/plain/vcto")], messages: [user("ses_a", "m1", T(1), "hello")] });
  try {
    const report = await w.run();
    assert.equal(w.unit(report.run.runId, "ses_a").disposition, "leftAsIs");
    assert.match(w.unit(report.run.runId, "ses_a").reason, /not in a project/);
    assert.deepEqual(w.calls.projectOf, ["/plain/vcto"]);
  } finally {
    w.done();
  }
});

test("the project chat is the conversation with the most recent message typed by a person; a chat whose latest message is scheduled loses to one with an older human message", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_sched", "/w/leasebot", { title: "Apartments" }), sess("ses_human", "/w/leasebot", { title: "Leasebot work" }), sess("ses_older", "/w/leasebot", { title: "Older chat" })],
    messages: [
      user("ses_sched", "s1", T(20), "set this up"),
      user("ses_sched", "s2", T(0.1), "Check the listings and report anything new today."),
      user("ses_human", "h1", T(3), "what is the status"),
      user("ses_older", "o1", T(30), "an old ask"),
    ],
    origins: { s2: "schedule" },
  });
  try {
    const report = await w.run();
    const thread = w.store.unitsOfRun(report.run.runId).find((u) => u.unitKey === "thread:leasebot").plan;
    assert.equal(thread.key, "ses_human", "the scheduled chat's last HUMAN message (20 days ago) is older than this one's (3 days ago)");
    assert.equal(thread.liveSessionId, "ses_human");
    assert.equal(thread.runnerUp.root, "ses_sched", "the runner-up is recorded");
    assert.equal(thread.candidates, 3);
  } finally {
    w.done();
  }
});

test("background messages (by origin, by prefix, by scheduled text) never start a topic and are counted apart", async () => {
  const sched = "Check the open pull requests and the deploy status and report anything that needs a person today.";
  const w = await makeWorld({
    projects: PROJECTS,
    schedule: [{ id: "s1", prompt: sched }],
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" })],
    messages: [
      user("ses_a", "m1", T(10), "Fix the login page please"),
      user("ses_a", "m2", T(9.9), sched),
      user("ses_a", "m3", T(9.8), '[Message from peer agent session "Dev" in workspace "x"]\nI changed the file'),
      user("ses_a", "m4", T(9.7), "a webhook-ish thing"),
      user("ses_a", "m5", T(9.6), "second human ask about pricing"),
      user("ses_a", "m6", T(9.5), "third human ask about footer"),
      user("ses_a", "m7", T(9.4), "fourth human ask about the logo"),
    ],
    origins: { m4: "webhook", m1: "user" },
  });
  try {
    const report = await w.run();
    const p = w.unit(report.run.runId, "ses_a");
    assert.deepEqual(p.background.byReason, { "origin:webhook": 1, prefix: 1, scheduled: 1 });
    assert.equal(p.background.count, 3);
    const memberIds = new Set(p.topics.flatMap((t) => t.members.map((m) => m.messageId)));
    for (const bg of ["m2", "m3", "m4"]) assert.equal(memberIds.has(bg), false, `${bg} is in no topic`);
    assert.equal(p.humanMessages, 4);
    assert.deepEqual(p.background.ids.sort(), ["m2", "m3", "m4"]);
  } finally {
    w.done();
  }
});

test("a conversation of one project chat with a scheduled follow-up in the hundreds yields few topics, not hundreds", async () => {
  const sched = "Search Apartments.com for new listings in the target area and message the matches that fit the saved criteria.";
  const messages = [user("ses_a", "h1", T(30), "set up the apartment search"), user("ses_a", "h2", T(29), "also add a saved criteria file")];
  for (let i = 0; i < 300; i++) messages.push(user("ses_a", `s${i}`, T(28) + i * 3600_000, sched));
  const w = await makeWorld({ projects: PROJECTS, sessions: [sess("ses_a", "/w/leasebot", { title: "Apartments.com" })], messages, schedule: [{ id: "x", prompt: sched }] });
  try {
    const p = w.unit((await w.run()).run.runId, "ses_a");
    assert.equal(p.background.count, 300);
    assert.ok(p.topics.length <= 3, `got ${p.topics.length}`);
    assert.equal(p.humanMessages, 2);
  } finally {
    w.done();
  }
});

test("a conversation with ten messages or fewer is wholly one topic: one source row, no per-message rows; its title never is a placeholder or a request's", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "New session - 2026-12-01T10:00:00.000Z" }), sess("ses_b", ENVIE, { title: "I'm ready to generate thread titles." }), sess("ses_c", ENVIE, { title: "Map filters" })],
    messages: [
      user("ses_a", "a1", T(2), "Add a dark mode toggle to the settings page. It should remember the choice."),
      user("ses_b", "b1", T(2), "Why is the address autocomplete slow"),
      user("ses_c", "c1", T(2), "x"),
    ],
    requests: [request("rq", "ses_b", "b1", { title: "Speed up address autocomplete" })],
  });
  try {
    const id = (await w.run()).run.runId;
    const a = w.unit(id, "ses_a");
    assert.equal(a.topics.length, 1);
    assert.deepEqual([a.topics[0].kind, a.topics[0].members, a.topics[0].sourceSessions], ["whole", [], ["ses_a"]]);
    assert.equal(a.topics[0].title, "Add a dark mode toggle to the settings page.", "a placeholder conversation title falls back to the first message's first sentence");
    assert.equal(w.unit(id, "ses_b").topics[0].title, "Why is the address autocomplete slow", "a request's title is never a sorted topic's title: the person's own first sentence is");
    assert.equal(w.unit(id, "ses_c").topics[0].title, "Map filters");
    w.store.applyRun(id);
    assert.equal(w.store.rowCounts().topic_source, 3);
    assert.equal(w.store.rowCounts().topic_message, 0);
    assert.ok(w.store.query("SELECT title FROM topic").every((t) => !/new session|ready to generate/i.test(t.title)));
  } finally {
    w.done();
  }
});

test("a conversation above ten messages is never sorted from its request records: with no answer it WAITS, its old rows are not touched, and no topic is made", async () => {
  const msgs = [
    user("ses_a", "m0", T(10), "early chatter"),
    user("ses_a", "m1", T(9), "Fix the login redirect"),
    user("ses_a", "m1b", T(8.9), "it also fails on mobile"),
    user("ses_a", "m2", T(8), "Add the pricing table"),
    user("ses_a", "m3", T(7), "ship the login fix"),
    ...Array.from({ length: 7 }, (_, i) => user("ses_a", `x${i}`, T(6.9 - i * 0.1), `one more thing, number ${i}`)),
  ];
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" })],
    messages: msgs,
    requests: [
      request("r1", "ses_a", "m1", { title: "Fix login redirect", commits: ["abc"], createdAt: T(9) }),
      request("r2", "ses_a", "m2", { title: "Add pricing table", createdAt: T(8) }),
    ],
  });
  try {
    const report = await w.run();
    const unit = w.store.unitsOfRun(report.run.runId).find((u) => u.plan?.root === "ses_a");
    assert.equal(unit.state, "waiting");
    assert.deepEqual([unit.plan.disposition, unit.plan.topics, unit.plan.waiting.reason, unit.plan.waiting.attempts], ["waiting", undefined, "no writer", 1]);
    assert.deepEqual([report.plan.totals.waiting, report.plan.totals.perRequestTopics, report.plan.totals.topics], [1, 0, 0]);
    assert.equal(w.store.unitsOfRun(report.run.runId).some((u) => u.unitKey.startsWith("thread:")), false, "no chat of the project is chosen from a conversation that has no plan");
    assert.match(w.calls.reports.at(-1), /Waiting for the model/);
  } finally {
    w.done();
  }
});

test("a topic quiet for three days or more is Done (quiet) with its outcome; one that ended long ago arrives already seen; recent ones stay Open", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_old", ENVIE, { title: "Old work" }), sess("ses_new", ENVIE, { title: "New work" }), sess("ses_wait", ENVIE, { title: "Waiting work" })],
    messages: [
      user("ses_old", "o1", T(12), "Fix the old bug"),
      answer("ses_old", "oa1", T(12) + 1000, "Fixed it.\n\nMore detail in the second paragraph."),
      user("ses_new", "n1", T(1), "Look at this today"),
      user("ses_wait", "w1", T(20), "Which database should we use?"),
    ],
    live: { asks: { ses_wait: 1 } },
  });
  try {
    const id = (await w.run()).run.runId;
    const old = w.unit(id, "ses_old").topics[0];
    assert.deepEqual([old.status, old.doneKind], ["done", "quiet"]);
    assert.equal(old.doneAt, T(12) + 3 * DAY, "done three days after its last activity");
    assert.equal(old.outcomeSeenAt, old.doneAt, "ended more than two days ago: it arrives in Older");
    assert.equal(old.whereItStood, "Fixed it.", "the answer's first paragraph says where it stood");
    assert.equal(old.outcome.asked, "Fix the old bug");
    assert.equal(w.unit(id, "ses_new").topics[0].status, "open");
    assert.equal(w.unit(id, "ses_new").topics[0].doneAt, null);
    const waiting = w.unit(id, "ses_wait").topics[0];
    assert.equal(waiting.status, "waiting", "never closed while it waits on the person, however old");
    assert.equal(waiting.doneKind, null);
  } finally {
    w.done();
  }
});

// ---- the model pass inside the planner ----

const longChat = (session = "ses_a", n = 12) => Array.from({ length: n }, (_, i) => user(session, `m${i + 1}`, T(20 - i), `human message number ${i + 1}`));
const modelWorld = (over = {}) => makeWorld({ projects: PROJECTS, sessions: [sess("ses_a", ENVIE, { title: "Envie lead dispatch" })], messages: longChat(), writer: async () => reply([["Login work", ["m1", "m2"]], ["Pricing work", ["m3", "m4", "m5"]]], ["m6"]), ...over });

test("a long conversation the records do not cover is sorted by the model: its titles and groups are used, ids it invented are dropped", async () => {
  const w = await modelWorld({ writer: async () => reply([["Login work", ["m1", "m2", "m99"]], ["Pricing work", ["m3", "m4", "m5"]]], ["m6"]) });
  try {
    const p = w.unit((await w.run()).run.runId, "ses_a");
    assert.deepEqual(p.topics.map((t) => [t.title, t.titleSource, t.members.map((m) => m.messageId)]), [["Login work", "generated", ["m1", "m2"]], ["Pricing work", "generated", ["m3", "m4", "m5"]]]);
    assert.deepEqual(p.plainChat, ["m6", "m7", "m8", "m9", "m10", "m11", "m12"], "the one the answer named, and every message it did not mention");
    assert.equal(w.calls.writer, 1);
    assert.equal(p.model.used, true);
    assert.equal(p.model.calls, 1);
  } finally {
    w.done();
  }
});

test("no writer, a refusing background setting, a failing model or a cap: the conversation WAITS (no plan, no topic), the reason is on the unit, and nothing is made from the records", async () => {
  for (const [name, over, reason, calls] of [
    ["no writer", { writer: null }, "no writer", 0],
    ["background off", { budget: { check: async () => ({ ok: false, reason: "off" }), record: async () => {} } }, "background budget: off", 0],
    ["a failing model", { writer: async () => { throw new Error("seat refused"); } }, /model failed: seat refused/, 2],
    ["an invalid answer", { writer: async () => "not json at all" }, /invalid answer/, 2],
    ["a cap", { caps: { callsPerRun: 0 } }, "cost cap: calls per run", 0],
  ]) {
    const w = await modelWorld(over);
    try {
      const report = await w.run();
      const u = w.store.unitsOfRun(report.run.runId).find((x) => x.plan?.root === "ses_a");
      assert.equal(u.state, "waiting", name);
      assert.equal(u.plan.topics, undefined, `${name}: no topic of any kind`);
      if (typeof reason === "string") assert.equal(u.plan.waiting.reason, reason, name);
      else assert.match(u.plan.waiting.reason, reason, name);
      assert.equal(w.calls.writer, calls, name);
      assert.deepEqual([report.plan.totals.waiting, report.plan.totals.topics, report.plan.totals.perRequestTopics], [1, 0, 0]);
      assert.deepEqual(report.plan.waiting.map((x) => x.title), ["Envie lead dispatch"]);
      assert.equal(w.store.latestRun({ runId: report.run.runId }).finishedAt !== null, true, `${name}: and the run still finished`);
    } finally {
      w.done();
    }
  }
});

test("a waiting conversation is tried again by the sweep, one per tick and at most every 30 minutes; once answered it is planned, inside the same run", async () => {
  let fail = true;
  const w = await modelWorld({ writer: async () => { if (fail) throw new Error("seat refused"); return reply([["Login work", ["m1", "m2"]]], ["m3"]); } });
  try {
    const report = await w.run();
    const runId = report.run.runId;
    assert.equal(w.store.unitsOfRun(runId).find((x) => x.plan?.root === "ses_a").state, "waiting");
    const callsAfterRun = w.calls.writer;
    // the same minute: not tried again
    assert.deepEqual(await w.planner.tick({ force: true }), { skipped: "waiting" });
    assert.equal(w.calls.writer, callsAfterRun);
    // 31 minutes later, still failing: tried again, attempts counted, the first wait kept
    w.clock.now += 31 * 60_000;
    assert.equal((await w.planner.tick({ force: true })).state, "waiting");
    const again = w.store.unitsOfRun(runId).find((x) => x.plan?.root === "ses_a").plan.waiting;
    assert.deepEqual([again.attempts, again.firstWaitAt], [2, NOW]);
    // answered
    fail = false;
    w.clock.now += 31 * 60_000;
    assert.equal((await w.planner.tick({ force: true })).state, "planned");
    const planned = w.store.unitsOfRun(runId).find((x) => x.plan?.root === "ses_a");
    assert.equal(planned.state, "planned");
    assert.deepEqual(planned.plan.topics.map((t) => t.title), ["Login work"]);
    assert.equal(w.store.latestRun({ runId }).report.plan.totals.waiting, 0, "the run's report is brought up to date");
    // nothing is waiting any more: the next tick has nothing to retry
    assert.equal(w.store.retryableCount(runId), 0);
  } finally {
    w.done();
  }
});

test("a retry of a waiting conversation keeps the run's count of calls that went ahead over a refusal, and adds its own", async () => {
  let fail = true;
  const taken = [{ total: 2, byReason: { "level-cap": 2 } }, { total: 1, byReason: { "level-cap": 1, "window-busy": 0 } }];
  const w = await modelWorld({ writer: async () => { if (fail) throw new Error("seat refused"); return reply([["Login work", ["m1", "m2"]]], ["m3"]); }, summary: () => taken.shift() ?? null });
  try {
    const report = await w.run();
    assert.equal(report.run.overLimit.total, 2);
    fail = false;
    w.clock.now += 31 * 60_000;
    assert.equal((await w.planner.tick({ force: true })).state, "planned");
    assert.deepEqual(w.store.latestRun({ runId: report.run.runId }).report.run.overLimit, { total: 3, byReason: { "level-cap": 3, "window-busy": 0 } });
  } finally {
    w.done();
  }
});

test("a conversation that waited 7 days for the model becomes ONE closed \"Earlier in …\" topic, with no model call", async () => {
  const w = await modelWorld({ writer: null });
  try {
    const report = await w.run();
    const runId = report.run.runId;
    w.clock.now += 7 * DAY - 60_000;
    assert.equal((await w.planner.tick({ force: true })).state, "waiting", "tried again, and still inside the 7 days");
    w.clock.now += 31 * 60_000;
    assert.equal((await w.planner.tick({ force: true })).state, "planned", "after the 7 days: one closed topic");
    const p = w.store.unitsOfRun(runId).find((x) => x.plan?.root === "ses_a").plan;
    assert.deepEqual(p.topics.map((t) => [t.title, t.kind, t.status, t.doneKind, t.humanMessages]), [["Earlier in Envie lead dispatch", "earlier", "done", "quiet", 12]]);
    assert.equal(p.model.gaveUp, true);
    assert.equal(w.calls.writer, 0);
    assert.equal(p.modelResult, undefined, "a stand-in is not an answer: it is never saved as one");
  } finally {
    w.done();
  }
});

// ---- a conversation of Manta's own whose work spans projects is sorted by the model, then placed by project ----

const MULTI_MESSAGES = [
  user("ses_multi", "x0", T(9), "I agree with your recommendations."),
  user("ses_multi", "x1", T(8), "do the envie thing"),
  user("ses_multi", "x2", T(7), "now ronda"),
  user("ses_multi", "x3", T(6), "and the ronda pricing"),
  user("ses_multi", "x4", T(5), "back to envie"),
  user("ses_multi", "x5", T(4), "ronda again"),
];

const multiWorld = (over = {}) => makeWorld({
  projects: PROJECTS,
  sessions: [sess("ses_multi", LEAD_HOME, { title: "Everything at once" })],
  messages: MULTI_MESSAGES,
  requests: [
    request("rq1", "ses_multi", "x1", { title: "Envie one", project: "envie" }),
    request("rq2", "ses_multi", "x2", { title: "Ronda one", project: "ronda" }),
    request("rq3", "ses_multi", "x4", { title: "Envie two", project: "envie" }),
    request("rq4", "ses_multi", "x5", { title: "Ronda two", project: "ronda" }),
  ],
  ...over,
});

test("a conversation across projects is sorted by the model: each topic goes to the project most of its messages point to, a tie to its first message's project, and a topic pointing nowhere stays plain chat", async () => {
  const w = await multiWorld({ writer: async () => reply([["Agreeing", ["m1"]], ["Pricing and the envie flow", ["m2", "m3", "m4"]], ["Back and forth", ["m5", "m6"]]]) });
  try {
    const p = w.unit((await w.run()).run.runId, "ses_multi");
    assert.equal(p.disposition, "sorted");
    assert.equal(w.calls.writer, 1, "six messages is a whole conversation for one project, but across projects it needs the model");
    assert.deepEqual(p.topics.map((t) => [t.title, t.titleSource, t.project, t.members.map((m) => m.messageId)]), [
      // x1 started an envie request, x2 a ronda one; x3 only follows the ronda request, so it points nowhere (it used to add a second ronda vote): envie 1, ronda 1, the first message's project
      ["Pricing and the envie flow", "generated", "envie", ["x1", "x2", "x3"]],
      ["Back and forth", "generated", "envie", ["x4", "x5"]], // x4 started an envie request, x5 a ronda one: envie 1, ronda 1, the first message's project
    ]);
    assert.deepEqual(p.plainChat, ["x0"], "x0 points to no project: no topic, no filler title");
    assert.equal(p.byRecords, undefined);
  } finally {
    w.done();
  }
});

test("a conversation across projects waits for the model like any other: no writer or a failing one makes no topic, and nothing is placed from the records", async () => {
  for (const over of [{ writer: null }, { writer: async () => { throw new Error("down"); } }]) {
    const w = await multiWorld(over);
    try {
      const report = await w.run();
      const u = w.store.unitsOfRun(report.run.runId).find((x) => x.plan?.root === "ses_multi");
      assert.equal(u.state, "waiting");
      assert.equal(u.plan.topics, undefined);
      assert.deepEqual([report.plan.totals.topics, report.plan.totals.waiting], [0, 1]);
    } finally {
      w.done();
    }
  }
});

test("a conversation across projects that waited 7 days for the model becomes one closed \"Earlier in …\" topic, in the project most of its request messages point to (a tie: the first one's)", async () => {
  const w = await multiWorld({ writer: null });
  try {
    const runId = (await w.run()).run.runId;
    w.clock.now += 7 * DAY + 60_000;
    assert.equal((await w.planner.tick({ force: true })).state, "planned");
    const p = w.store.unitsOfRun(runId).find((x) => x.plan?.root === "ses_multi").plan;
    assert.deepEqual(p.topics.map((t) => [t.title, t.kind, t.project, t.humanMessages]), [["Earlier in Everything at once", "earlier", "envie", 6]], "the request messages: envie x1 and x4, ronda x2 and x5 (x3 only follows a ronda request): a tie, the first message's project");
    assert.equal(w.calls.writer, 0);
  } finally {
    w.done();
  }
});

test("in a conversation across projects, a message that launched work but points to no project and follows no topic is not given a topic of no project: it stays plain chat and the work is unattached", async () => {
  const w = await multiWorld({
    writer: async () => reply([["Pricing and the envie flow", ["m2", "m3", "m4"]], ["Back and forth", ["m5", "m6"]]]),
    sessions: [sess("ses_multi", LEAD_HOME, { title: "Everything at once" }), sess("ses_job", ENVIE, { createdAt: T(8.9), updatedAt: T(8.8), parentId: "ses_multi" })],
    jobs: [{ id: "jobX", childSessionID: "ses_job", parentSessionID: "ses_multi", status: "done", createdAt: T(8.9), finishedAt: T(8.8), project: { slug: "envie" } }],
  });
  try {
    const p = w.unit((await w.run()).run.runId, "ses_multi");
    assert.ok(p.topics.every((t) => typeof t.project === "string" && t.project), "every topic has a project");
    assert.deepEqual(p.topics.map((t) => t.kind), ["model", "model"]);
    assert.deepEqual(p.plainChat, ["x0"]);
    assert.deepEqual(p.unattached.map((x) => x.sessionId), ["ses_job"]);
  } finally {
    w.done();
  }
});

// A request's label is the project its message mentions; its jobs ran where the work is for. The jobs' project outweighs the label (issue #32).
const RONDA = "/w/ronda";
const labelledWorld = (over = {}) => multiWorld({
  writer: async () => reply([["The envie-labelled ask", ["m2"]], ["The rest", ["m3", "m4", "m5", "m6"]]]),
  sessions: [sess("ses_multi", LEAD_HOME, { title: "Everything at once" }), sess("ses_job", RONDA, { createdAt: T(7.9), updatedAt: T(7.8), parentId: "ses_multi" })],
  jobs: [{ id: "jobX", childSessionID: "ses_job", parentSessionID: "ses_multi", status: "done", createdAt: T(7.9), finishedAt: T(7.8), project: { slug: "ronda" } }],
  requests: [
    request("rq1", "ses_multi", "x1", { title: "Envie one", project: "envie", childSessions: ["ses_job"] }),
    request("rq2", "ses_multi", "x2", { title: "Ronda one", project: "ronda" }),
    request("rq3", "ses_multi", "x4", { title: "Envie two", project: "envie" }),
    request("rq4", "ses_multi", "x5", { title: "Ronda two", project: "ronda" }),
  ],
  ...over,
});

test("across projects, a request labelled with one project whose job ran in another counts as the job's project; a request with no job keeps its label", async () => {
  const w = await labelledWorld();
  try {
    const p = w.unit((await w.run()).run.runId, "ses_multi");
    assert.deepEqual(p.topics.map((t) => [t.title, t.project]), [["The envie-labelled ask", "ronda"], ["The rest", "ronda"]], "x1 says envie, its job ran in ronda");
  } finally {
    w.done();
  }
  const noJob = await labelledWorld({ jobs: [], sessions: [sess("ses_multi", LEAD_HOME, { title: "Everything at once" })] });
  try {
    const p = noJob.unit((await noJob.run()).run.runId, "ses_multi");
    assert.deepEqual(p.topics.map((t) => [t.title, t.project]), [["The envie-labelled ask", "envie"], ["The rest", "ronda"]], "no job record: the label is all there is");
  } finally {
    noJob.done();
  }
});

test("a conversation whose only requests are labelled envie but whose jobs all ran in ronda is a ronda conversation, not a split one", async () => {
  const w = await labelledWorld({ requests: [request("rq1", "ses_multi", "x1", { title: "Envie one", project: "envie", childSessions: ["ses_job"] })] });
  try {
    const p = w.unit((await w.run()).run.runId, "ses_multi");
    assert.deepEqual(p.projects, ["ronda"]);
  } finally {
    w.done();
  }
});

// A message points to a project only when it STARTED one of its group's requests; a message that merely follows a request points nowhere.
const followUpWorld = (writer) => multiWorld({
  writer,
  messages: MULTI_MESSAGES.slice(0, 5), // x3 and x4 start no request here: only rq1 (x1, envie) and rq2 (x2, ronda) exist, so both only follow rq2
  requests: [
    request("rq1", "ses_multi", "x1", { title: "Envie one", project: "envie" }),
    request("rq2", "ses_multi", "x2", { title: "Ronda one", project: "ronda" }),
  ],
});

test("across projects, a topic made only of follow-ups to a project's request is not placed in that project: it is not made, its messages stay plain chat", async () => {
  const w = await followUpWorld(async () => reply([["Ronda start", ["m3"]], ["Only follow-ups", ["m4", "m5"]]]));
  try {
    const p = w.unit((await w.run()).run.runId, "ses_multi");
    assert.deepEqual(p.topics.map((t) => [t.title, t.project, t.members.map((m) => m.messageId)]), [["Ronda start", "ronda", ["x2"]]], "x3 and x4 follow the ronda request that x2 started, which is in another topic");
    assert.deepEqual(p.plainChat, ["x0", "x1", "x3", "x4"]);
  } finally {
    w.done();
  }
});

test("across projects, a topic with one request message of project Y and follow-ups to a request of project X goes to Y", async () => {
  const w = await followUpWorld(async () => reply([["Ronda start", ["m3"]], ["Envie ask, then ronda follow-ups", ["m2", "m4", "m5"]]]));
  try {
    const p = w.unit((await w.run()).run.runId, "ses_multi");
    assert.deepEqual(p.topics.map((t) => [t.title, t.project, t.members.map((m) => m.messageId)]), [
      ["Envie ask, then ronda follow-ups", "envie", ["x1", "x3", "x4"]], // envie 1 (x1), ronda 0: the follow-ups x3, x4 used to make it ronda 2 to 1
      ["Ronda start", "ronda", ["x2"]],
    ]);
  } finally {
    w.done();
  }
});

test("across projects, a message that launched work and only follows a request is not given a topic of that request's project: it stays plain chat and the work is unattached", async () => {
  const w = await multiWorld({
    writer: async () => reply([["Back and forth", ["m5", "m6"]]]),
    sessions: [sess("ses_multi", LEAD_HOME, { title: "Everything at once" }), sess("ses_job", ENVIE, { createdAt: T(5.5), updatedAt: T(5.4), parentId: "ses_multi" })],
    jobs: [{ id: "jobX", childSessionID: "ses_job", parentSessionID: "ses_multi", status: "done", createdAt: T(5.5), finishedAt: T(5.4), project: { slug: "envie" } }],
  });
  try {
    const p = w.unit((await w.run()).run.runId, "ses_multi");
    assert.deepEqual(p.topics.map((t) => t.kind), ["model"], "no launch topic: x3 launched the job but only follows the ronda request x2 started");
    assert.ok(p.plainChat.includes("x3"));
    assert.deepEqual(p.unattached.map((x) => x.sessionId), ["ses_job"]);
  } finally {
    w.done();
  }
});

// ---- idempotency, resume, undo ----

const stable = (report) => JSON.stringify(report.plan);

test("two runs over unchanged inputs give the same ids and the same plan, and the second makes no model call", async () => {
  const w = await modelWorld();
  try {
    const first = await w.run();
    assert.equal(w.calls.writer, 1);
    w.clock.now += 3 * 3600_000;
    const key = w.store.unitsOfRun(first.run.runId).find((u) => u.plan?.root === "ses_a").unitKey;
    // a second full run is only due after a day: force it by ageing the first one
    w.clock.now += 25 * 3600_000;
    const second = await w.run();
    assert.notEqual(second.run.runId, first.run.runId);
    assert.equal(w.calls.writer, 1, "zero new calls");
    assert.equal(second.run.modelCalls, 0);
    assert.equal(stable(second), stable(first), "same topic ids, same plan, same report apart from the run's own timestamps");
    assert.equal(w.store.unitsOfRun(second.run.runId).find((u) => u.plan?.root === "ses_a").unitKey, key, "same unit key");
    assert.deepEqual(w.unit(second.run.runId, "ses_a").topics.map((t) => t.id), w.unit(first.run.runId, "ses_a").topics.map((t) => t.id));
  } finally {
    w.done();
  }
});

test("changing one conversation's messages plans only that conversation again; the model answer of the others is not asked for twice", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "Chat A" }), sess("ses_b", "/w/ronda", { title: "Chat B" })],
    messages: [...longChat("ses_a"), ...longChat("ses_b").map(([s, id, ...r]) => [s, `b${id}`, ...r])],
    writer: async () => reply([["Some work", ["m1", "m2", "m3"]]], ["m4", "m5", "m6"]),
  });
  try {
    const first = await w.run();
    assert.equal(w.calls.writer, 2);
    w.addUser("ses_a", "m13", T(5), "a brand new ask in chat A");
    w.clock.now += 25 * 3600_000;
    const messagesReadBefore = w.calls.messages.length;
    const second = await w.run();
    assert.equal(w.calls.writer, 3, "only chat A was asked about again");
    assert.equal(second.run.modelCalls, 1);
    const reused = (root) => w.unit(second.run.runId, root).model.fresh.calls === 0;
    assert.equal(reused("ses_b"), true, "chat B's plan came from the first run");
    assert.equal(reused("ses_a"), false);
    assert.equal(w.unit(second.run.runId, "ses_a").humanMessages, 13);
    assert.ok(w.calls.messages.length > messagesReadBefore, "every unit's messages are read to know whether anything changed");
    assert.equal(first.plan.totals.modelCallsBehindPlans, 2);
    assert.equal(second.plan.totals.modelCallsBehindPlans, 2, "the plans of the second run still stand on two calls: the new one replaced chat A's");
  } finally {
    w.done();
  }
});

test("a run killed after some units resumes on restart: the saved units are reused (no model call), the rest are planned, and the run finishes once", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE), sess("ses_b", "/w/ronda"), sess("ses_c", "/w/leasebot")],
    messages: [...longChat("ses_a"), ...longChat("ses_b").map(([s, id, ...r]) => [s, `b${id}`, ...r]), ...longChat("ses_c").map(([s, id, ...r]) => [s, `c${id}`, ...r])],
    writer: async () => reply([["Some work", ["m1", "m2", "m3"]]], ["m4", "m5", "m6"]),
  });
  try {
    // the process dies while saving the third unit
    const realSave = w.store.savePlanUnit;
    let saves = 0;
    w.store.savePlanUnit = (a) => {
      if (++saves === 3) throw new Error("killed");
      return realSave(a);
    };
    const crashed = await w.planner.tick({ budgetMs: Infinity, force: true });
    assert.match(crashed.error, /killed/);
    const run = w.store.unfinishedRun();
    assert.ok(run, "the run is left unfinished");
    assert.equal(w.store.unitsOfRun(run.runId).length, 2);
    const callsBefore = w.calls.writer;
    assert.equal(callsBefore, 3, "the third unit's answer had been paid for before the kill");

    // restart: a new planner on the same store
    w.store.savePlanUnit = realSave;
    const again = createTopicPlanner(w.deps);
    const done = await again.runToCompletion();
    assert.equal(done.finished, true);
    assert.equal(done.report.run.runId, run.runId, "the same run finished");
    assert.equal(w.store.query("SELECT count(*) AS n FROM topic_migration")[0].n, 1, "one run, finished once");
    const units = w.store.unitsOfRun(run.runId);
    assert.equal(units.filter((u) => !u.unitKey.startsWith("thread:")).length, 3);
    assert.equal(w.calls.writer, 4, "the two saved units were not asked about again; the killed one was");
    assert.equal(w.store.latestRun({ runId: run.runId }).finishedAt !== null, true);
    assert.equal(w.calls.reports.length, 1, "the report was written once");
  } finally {
    w.done();
  }
});

test("a unit whose messages can't be read in time is failed and never planned from a part; the next run tries it again", async () => {
  const w = await makeWorld({ projects: PROJECTS, sessions: [sess("ses_a", ENVIE), sess("ses_b", "/w/ronda")], messages: [user("ses_a", "m1", T(2), "hello a"), user("ses_b", "m2", T(2), "hello b")], readFails: ["ses_a"] });
  try {
    const first = await w.run();
    const a = w.store.unitsOfRun(first.run.runId).find((u) => u.state === "failed");
    assert.equal(a.error, "read budget");
    assert.equal(a.plan, null, "no partial plan");
    assert.equal(w.unit(first.run.runId, "ses_b").disposition, "sorted", "the other unit is unaffected");
    assert.deepEqual(first.plan.failures.map((f) => f.error), ["read budget"]);
    w.state.readFails.clear();
    w.clock.now += 25 * 3600_000;
    const second = await w.run();
    assert.equal(w.unit(second.run.runId, "ses_a").disposition, "sorted");
    assert.equal(second.plan.failures.length, 0);
  } finally {
    w.done();
  }
});

test("a read that runs out of time once is tried again at once; only a second miss fails the unit", async () => {
  const w = await makeWorld({ projects: PROJECTS, sessions: [sess("ses_a", ENVIE)], messages: [user("ses_a", "m1", T(2), "hello a")], readFlaky: ["ses_a"] });
  try {
    const report = await w.run();
    assert.equal(w.unit(report.run.runId, "ses_a").disposition, "sorted");
    assert.equal(w.calls.messages.length, 2, "two reads of the same conversation");
    assert.equal(report.plan.failures.length, 0);
  } finally {
    w.done();
  }
});

test("apply then undo by run id: the founder's move stays, with its topic; everything else of the run goes; the run reads undone", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" })],
    messages: longChat(),
    writer: async () => reply([["Login work", ["m1", "m2"]], ["Pricing work", ["m3", "m4", "m5"]]], ["m6"]),
  });
  try {
    const { runId } = (await w.run()).run;
    const before = w.store.rowCounts();
    const r = w.store.applyRun(runId);
    assert.deepEqual(r.failed, []);
    const rows = w.store.query("SELECT id, title, thread_key FROM topic ORDER BY created_at");
    assert.deepEqual(rows.map((t) => [t.title, t.thread_key]), [["Login work", "ses_a"], ["Pricing work", "ses_a"]], "the topics name their project chat");
    assert.equal(w.store.rowCounts().project_thread, 1);
    assert.equal(w.store.rowCounts().topic_message, 5);
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(w.store.query("PRAGMA database_list").find((x) => x.name === "main").file);
    raw.prepare("INSERT INTO topic_move (session_id, message_id, from_topic, to_topic, at, by) VALUES ('ses_a','m1',?,?,1,'user')").run(rows[0].id, rows[1].id);
    raw.prepare("UPDATE topic_message SET topic_id=?, reason='moved', run_id=NULL WHERE message_id='m1'").run(rows[1].id);
    raw.close();
    w.store.undoRun(runId);
    assert.deepEqual(w.store.query("SELECT message_id, reason FROM topic_message"), [{ message_id: "m1", reason: "moved" }]);
    assert.deepEqual(w.store.query("SELECT title FROM topic").map((t) => t.title), ["Pricing work"]);
    assert.equal(w.store.latestRun({ runId }).mode, "undone");
    assert.equal(w.store.undoRun(runId).undone, false);
    assert.equal(w.store.rowCounts().topic_source, 0);
    assert.equal(w.store.rowCounts().topic_outcome, 1, "only the kept topic keeps its outcome");
    assert.equal(before.topic, 0, "nothing was in the store before the run was applied");
  } finally {
    w.done();
  }
});

test("a first plan waits for the boot delay; a finished run is not repeated for a day, but a new planner version plans at once", async () => {
  const w = await makeWorld({ projects: PROJECTS, sessions: [sess("ses_a", ENVIE)], messages: [user("ses_a", "m1", T(2), "hi")], delayMs: 120_000 });
  try {
    w.planner.start();
    assert.deepEqual(await w.planner.sweep(), { skipped: "boot delay" });
    assert.equal(w.store.latestRun(), null);
    w.clock.now += 121_000;
    const first = await w.planner.sweep();
    assert.equal(first.finished, true);
    assert.deepEqual(await w.planner.sweep(), { skipped: "not due" });
    w.clock.now += 23 * 3600_000;
    assert.deepEqual(await w.planner.sweep(), { skipped: "not due" });
    w.clock.now += 2 * 3600_000;
    assert.equal((await w.planner.sweep()).finished, true, "a day later");
    // an older planner's run is not continued: the version it was made by is gone
    w.store.startRun({ runId: "old", version: 0, startedAt: w.clock.now + 1 });
    assert.equal((await w.planner.sweep()).finished, true);
    assert.equal(w.store.latestRun({ runId: "old" }).report.superseded, true);
  } finally {
    w.done();
  }
});

test("a topic store the planner can't use switches sorting off with one log line and leaves everything else alone", async () => {
  const w = await makeWorld({ projects: PROJECTS, sessions: [sess("ses_a", ENVIE)], messages: [user("ses_a", "m1", T(2), "hi")] });
  try {
    const logs = [];
    w.store.ensure = () => { throw new TopicStoreError("unsupported_version", "newer"); };
    const planner = createTopicPlanner({ ...w.deps, log: (...a) => logs.push(a.join(" ")) });
    assert.deepEqual(await planner.tick({ force: true }), { skipped: "store" });
    assert.deepEqual(await planner.tick({ force: true }), { skipped: "disabled" });
    assert.deepEqual(await planner.tick({ force: true }), { skipped: "disabled" });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /unsupported_version/);
    assert.equal(planner.isDisabled(), true);
  } finally {
    w.done();
  }
});

test("a message the model left as plain chat that launched work joins the topic of the nearest earlier message of the person that is in one; only with none before it does it become a topic of its own, titled by the work", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" }), sess("ses_j1", ENVIE, { createdAt: T(9.5) }), sess("ses_j2", ENVIE, { createdAt: T(9.4) }), sess("ses_j3", ENVIE, { createdAt: T(7.45) })],
    messages: [
      user("ses_a", "m0", T(10), "please run the weekly cleanup of the old assets"),
      user("ses_a", "m1", T(9), "Fix the login redirect"),
      user("ses_a", "m1b", T(8.9), "it also fails on mobile"),
      user("ses_a", "m2", T(8), "Add the pricing table"),
      user("ses_a", "m3", T(7.5), "ship the login fix"),
      ...Array.from({ length: 7 }, (_, i) => user("ses_a", `x${i}`, T(7 - i * 0.1), `more on the pricing table, number ${i}`)),
    ],
    // numbering follows time: m1 = m0, m2 = m1, m3 = m1b, m4 = m2, m5 = m3, m6.. = x0..x6
    writer: async () => reply([["Login redirect", ["m2", "m3"]], ["Pricing table", ["m4", "m6", "m7", "m8", "m9", "m10", "m11", "m12"]]], ["m1", "m5"]),
    requests: [request("r1", "ses_a", "m1", { title: "Fix login redirect", createdAt: T(9) }), request("r2", "ses_a", "m2", { title: "Add pricing table", createdAt: T(8) })],
    jobs: [
      { id: "j1", title: "Weekly asset cleanup", childSessionID: "ses_j1", parentSessionID: "ses_a", status: "done", createdAt: T(9.5), finishedAt: T(9.4) },
      { id: "j2", title: "Weekly asset cleanup, second pass", childSessionID: "ses_j2", parentSessionID: "ses_a", status: "done", createdAt: T(9.4), finishedAt: T(9.3) },
      { id: "j3", title: "Ship the login fix", childSessionID: "ses_j3", parentSessionID: "ses_a", status: "done", createdAt: T(7.45), finishedAt: T(7.4) },
    ],
  });
  try {
    const id = (await w.run()).run.runId;
    const p = w.unit(id, "ses_a");
    const launch = p.topics.find((t) => t.kind === "launch");
    assert.equal(launch.title, "Weekly asset cleanup", "no earlier topic to join, and no request names it: the work's title does");
    assert.deepEqual(launch.work.map((x) => x.sessionId).sort(), ["ses_j1", "ses_j2"], "both runs of one message sit under its one topic");
    assert.deepEqual(launch.members.map((m) => m.messageId), ["m0"]);
    // m3 ("ship the login fix") was left as plain chat but launched j3: it joins the nearest earlier topic's message, m2's "Pricing table" topic
    const pricing = p.topics.find((t) => t.title === "Pricing table");
    assert.equal(pricing.members.some((m) => m.messageId === "m3"), true, "the launching message joined the topic of the message before it");
    assert.deepEqual(pricing.work.map((x) => x.sessionId), ["ses_j3"]);
    assert.equal(p.topics.filter((t) => t.kind === "launch").length, 1, "and made no topic of its own");
    assert.equal(p.plainChat.includes("m3"), false);
    assert.deepEqual(p.unattached, []);
    assert.equal(w.unit(id, "ses_j1").topicId, launch.id);
    assert.equal(w.unit(id, "ses_j3").topicId, pricing.id);
    assert.equal(p.topics.some((t) => t.titleSource === "request"), false, "no sorted topic is titled by a request record");
  } finally {
    w.done();
  }
});

// ---- the founder test and the done rules inside the planner (phase 2, round 2) ----

test("who typed it: once the box records senders, only a `user` record or a command the person ran is the founder's; older messages are judged by their text", async () => {
  const w = await makeWorld({
    projects: PROJECTS,
    coverageStart: T(5),
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" }), sess("ses_prog", ENVIE, { title: "Only programs" })],
    messages: [
      user("ses_a", "old1", T(9), "the very first ask, before the record"),
      user("ses_a", "old2", T(8), "Fix the login page"),
      user("ses_a", "u1", T(4), "typed in the app"),
      user("ses_a", "c1", T(3.9), "the expanded text of a slash command"),
      user("ses_a", "unk1", T(3.8), "Retry this chat's refused @dev handoffs now"),
      user("ses_a", "none1", T(3.7), "Hourly monitor report: wrapper timeout streak"),
      user("ses_a", "trk1", T(3.6), "Item #3 now has the label ready"),
      user("ses_prog", "p1", T(2), "Read-only live check of the monitor"),
      user("ses_prog", "p2", T(1.9), "Read-only live check of the monitor, second"),
    ],
    origins: { u1: "user", unk1: "unknown", trk1: "tracker", p1: "unknown" },
    commands: { c1: { name: "review", arguments: "" } },
  });
  try {
    const id = (await w.run()).run.runId;
    const a = w.unit(id, "ses_a");
    assert.deepEqual(a.background.byReason, { "origin:unknown": 1, "no origin record": 1, "origin:tracker": 1 });
    assert.equal(a.humanMessages, 4, "two from before the record, the typed one and the command");
    const inTopics = new Set(a.topics.flatMap((t) => t.members.map((m) => m.messageId)));
    for (const bg of ["unk1", "none1", "trk1"]) assert.equal(inTopics.has(bg), false, `${bg} is a program's`);
    const prog = w.unit(id, "ses_prog");
    assert.deepEqual([prog.disposition, prog.reason], ["nothing", "no message typed by a person"], "a conversation of programs only starts no topic");
  } finally {
    w.done();
  }
});

/** A chat of `n` messages typed within the last day, so the three-day quiet rule never decides; the writer's answer is fixed. */
const recentChat = (n) => Array.from({ length: n }, (_, i) => user("ses_a", `m${i + 1}`, T(1) + i * 60_000, `human message number ${i + 1}`));
const rawReply = (topics, plainChat = []) => JSON.stringify({ topics, plainChat });
const job = (id, child, over = {}) => ({ id, title: id, childSessionID: child, parentSessionID: "ses_a", status: "done", createdAt: T(1) + 10_000, finishedAt: T(1) + 20_000, ...over });

test("a topic the model says has ended is Done at once when nothing runs, nothing waits on the person and no work failed; otherwise it stays as it is", async () => {
  const ended = (title, ids) => ({ title, messageIds: ids, whereItStood: "stood", conclusionOrNull: `${title} is finished` });
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" }), sess("ses_j1", ENVIE), sess("ses_j2", ENVIE)],
    messages: recentChat(12),
    requests: [request("r1", "ses_a", "m3", { title: "fix B", createdAt: T(1), childSessions: ["ses_j1"] }), request("r2", "ses_a", "m5", { title: "run C", createdAt: T(1), childSessions: ["ses_j2"] })],
    jobs: [job("j1", "ses_j1", { status: "failed" }), job("j2", "ses_j2", { status: "running", finishedAt: null })],
    live: { asks: { ses_a: 1 } },
    writer: async () => rawReply([
      ended("Clean", ["m1", "m2"]),
      ended("Failed work", ["m3", "m4"]),
      ended("Running work", ["m5", "m6"]),
      { title: "Still going", messageIds: ["m7"], whereItStood: "stood", conclusionOrNull: null },
      ended("Asked", ["m8", "m9", "m10", "m11", "m12"]),
    ]),
  });
  try {
    const report = await w.run();
    const p = w.unit(report.run.runId, "ses_a");
    const by = Object.fromEntries(p.topics.map((t) => [t.title, t]));
    assert.deepEqual(report.plan.projects.find((x) => x.project === "envie").activeOnDayOne, { total: 4, waiting: 2, inProgress: 1, open: 1 }, "every topic but the done one would show as active on day one");
    assert.match(w.calls.reports.at(-1), /Active on day one: 4 \(waiting 2, in progress 1, open 1\)\./);
    assert.deepEqual([by.Clean.status, by.Clean.doneKind, by.Clean.conclusion], ["done", "done", "Clean is finished"]);
    assert.equal(by.Clean.doneAt, T(1) + 60_000, "it ended with its last message");
    assert.equal(by.Clean.outcomeSeenAt, null, "ended less than two days ago: not yet in Older");
    assert.equal(by.Clean.outcome.conclusion, "Clean is finished");
    assert.deepEqual([by["Failed work"].status, by["Failed work"].doneKind], ["waiting", null], "failed work: it waits on the person");
    assert.deepEqual([by["Running work"].status, by["Running work"].doneKind], ["inProgress", null]);
    assert.deepEqual([by["Still going"].status, by["Still going"].doneKind], ["open", null], "no conclusion from the model: the quiet rule still applies, and it is recent");
    assert.deepEqual([by.Asked.status, by.Asked.doneKind], ["waiting", null], "an open question");
  } finally {
    w.done();
  }
});

test("a topic that exists only because its message launched work is Done when all of that work finished well; failed or running work keeps it as it is; a long-ended one arrives in Older", async () => {
  // the launching messages come before every topic the model finds, so none can take them in: each becomes a topic of its own
  const rest = (from, n) => Array.from({ length: n }, (_, i) => user("ses_a", `k${i}`, from + i * 1000, `a covered ask, number ${i}`));
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" }), ...["ok", "bad", "bad2", "run"].map((k) => sess(`ses_${k}`, ENVIE))],
    messages: [
      user("ses_a", "mA", T(1.5), "please run the weekly cleanup of the old assets"), answer("ses_a", "aA", T(1.5) + 1000, "Cleanup started.\n\nSecond paragraph."),
      user("ses_a", "mB", T(1.4), "rebuild the thumbnails"),
      user("ses_a", "mC", T(1.3), "regenerate the sitemap"),
      ...rest(T(0.5), 8),
    ],
    // time order: mA = m1, mB = m2, mC = m3, k0..k7 = m4..m11
    writer: async () => reply([["Covered work", ["m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11"]]], ["m1", "m2", "m3"]),
    jobs: [
      job("jok", "ses_ok", { createdAt: T(1.5) + 5000, finishedAt: T(1.5) + 9000 }),
      job("jbad", "ses_bad", { createdAt: T(1.4) + 5000, finishedAt: T(1.4) + 9000, status: "failed" }),
      job("jbad2", "ses_bad2", { createdAt: T(1.4) + 10_000, finishedAt: T(1.4) + 19_000 }),
      job("jrun", "ses_run", { createdAt: T(1.3) + 5000, finishedAt: null, status: "running" }),
    ],
  });
  try {
    const p = w.unit((await w.run()).run.runId, "ses_a");
    const launch = p.topics.filter((t) => t.kind === "launch");
    const of = (id) => launch.find((t) => t.work.some((x) => x.jobId === id));
    assert.deepEqual([of("jok").status, of("jok").doneKind, of("jok").conclusion], ["done", "done", "Cleanup started."], "the first paragraph of the answer is its conclusion");
    assert.equal(of("jok").doneAt, T(1.5) + 9000);
    assert.equal(of("jok").outcomeSeenAt, null, "ended less than two days ago");
    assert.deepEqual([of("jbad").status, of("jbad").doneKind], ["open", null], "one run failed and a later one went well: not all of it finished well, so it is not closed");
    assert.equal(of("jrun").status, "inProgress");
  } finally {
    w.done();
  }
  const old = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" }), sess("ses_old", ENVIE)],
    messages: [user("ses_a", "mD", T(30), "prune the stale branches"), ...rest(T(0.5), 10)],
    writer: async () => reply([["Covered work", ["m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11"]]], ["m1"]),
    jobs: [job("jold", "ses_old", { createdAt: T(30) + 5000, finishedAt: T(30) + 9000 })],
  });
  try {
    const t = old.unit((await old.run()).run.runId, "ses_a").topics.find((x) => x.kind === "launch");
    assert.deepEqual([t.status, t.doneKind, t.outcomeSeenAt], ["done", "done", t.doneAt], "ended long ago and fine: done by its work, not by the quiet rule, already in Older");
  } finally {
    old.done();
  }
});

test("a long conversation is sorted window by window with the topics found so far: work that crosses the 60-message boundary is one topic, and its last word on having ended wins", async () => {
  const seen = [];
  const w = await makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" })],
    messages: recentChat(70),
    writer: async ({ instruction }) => {
      seen.push(instruction);
      if (seen.length === 1) return rawReply([{ title: "Login rework", messageIds: ["m1", "m2", "m60"], whereItStood: "half done", conclusionOrNull: "login shipped" }], []);
      return rawReply([{ continues: "T1", messageIds: ["m1", "m2"], whereItStood: "polishing", conclusionOrNull: null }, { title: "Pricing", messageIds: ["m3"], whereItStood: "x", conclusionOrNull: null }]);
    },
  });
  try {
    const p = w.unit((await w.run()).run.runId, "ses_a");
    assert.equal(seen.length, 2);
    assert.match(seen[1], /T1: Login rework — half done/);
    const login = p.topics.find((t) => t.title === "Login rework");
    assert.equal(login.members.length, 5, "three from the first window, two from the second");
    assert.equal(p.topics.filter((t) => t.title === "Login rework").length, 1, "one topic, not one per window");
    assert.deepEqual([login.status, login.doneKind], ["open", null], "the second window said it was still going: not done");
  } finally {
    w.done();
  }
});

test("a registered folder that holds other registered projects is a workspace root: its chats stay rows, a chat in a project inside it is still sorted", async () => {
  const projects = { "/w/code": "code", "/w/code/app": "app" };
  const build = (containers) => makeWorld({
    projects,
    containers,
    sessions: [sess("ses_in_code", "/w/code", { title: "Root chat" }), sess("ses_in_app", "/w/code/app", { title: "App chat" }), sess("ses_manta", LEAD_HOME, { title: "Manta moving code" }), sess("ses_j", "/w/code/app")],
    messages: [user("ses_in_code", "c1", T(2), "hello"), user("ses_in_app", "a1", T(2), "fix the app"), user("ses_manta", "h1", T(1), "do the thing"), user("ses_j", "j1", T(1), "job prompt")],
    jobs: [{ id: "jh", childSessionID: "ses_j", parentSessionID: "ses_manta", status: "done", createdAt: T(1), finishedAt: T(1) + 5, project: { slug: "code" } }],
  });
  const w = await build(["code"]);
  try {
    const id = (await w.run()).run.runId;
    const inCode = w.unit(id, "ses_in_code");
    assert.equal(inCode.disposition, "leftAsIs");
    assert.equal(inCode.project, null);
    assert.deepEqual(inCode.topics ?? [], [], "no topics for a chat outside any project");
    assert.equal(w.unit(id, "ses_in_app").disposition, "sorted");
    assert.equal(w.unit(id, "ses_in_app").project, "app");
    assert.equal(w.unit(id, "ses_manta").project, null, "work whose job names the workspace root has no project either");
    assert.equal(w.unit(id, "ses_manta").disposition, "leftAsIs");
    assert.equal(w.store.unitsOfRun(id).some((u) => u.unitKey === "thread:code"), false, "the workspace root gets no project chat");
    assert.equal(w.store.unitsOfRun(id).some((u) => u.unitKey === "thread:app"), true);
  } finally {
    w.done();
  }
  // a project with no project inside it is unaffected: the same folders with nothing marked as a container sort as before
  const plain = await build([]);
  try {
    const id = (await plain.run()).run.runId;
    assert.equal(plain.unit(id, "ses_in_code").disposition, "sorted");
    assert.equal(plain.unit(id, "ses_in_code").project, "code");
  } finally {
    plain.done();
  }
});

// ---- version 2 rules: the active rule, the saved answers, the box-wide one-off ----

test("a sorted topic is active only with a reason now: a message of the person within 3 days, running work, or something waiting; finished work does not hold it open", async () => {
  // twelve messages in the topic under test, then the time of the last one is moved: the model's topics are all open (no conclusion)
  const mk = (ageOfLastDays, extra = {}) => makeWorld({
    projects: PROJECTS,
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead" }), sess("ses_j", ENVIE)],
    messages: Array.from({ length: 12 }, (_, i) => user("ses_a", `m${i + 1}`, T(ageOfLastDays) - (11 - i) * 60_000, `message ${i + 1} about the topic`)),
    writer: async () => rawReply([{ title: "The topic", messageIds: Array.from({ length: 12 }, (_, i) => `m${i + 1}`), whereItStood: "stood", conclusionOrNull: null }]),
    ...extra,
  });
  const withWork = (ageOfLastDays, job) => mk(ageOfLastDays, {
    requests: [request("r1", "ses_a", "m3", { title: "work", createdAt: T(ageOfLastDays), childSessions: ["ses_j"] })],
    jobs: [{ id: "j", title: "work", childSessionID: "ses_j", parentSessionID: "ses_a", createdAt: T(ageOfLastDays) + 1000, ...job }],
  });
  const cases = [
    ["the founder's message was 2 days ago: active", () => mk(2), ["open", null]],
    ["finished work yesterday does not keep a topic nobody has written in for 4 days", () => withWork(4, { status: "done", finishedAt: T(1) }), ["done", "quiet"]],
    ["running work holds it", () => withWork(4, { status: "running" }), ["inProgress", null]],
    ["a failed task that ended yesterday still waits on the person", () => withWork(5, { status: "failed", finishedAt: T(1) }), ["waiting", null]],
    ["a failed task that ended 3 days ago no longer does", () => withWork(5, { status: "failed", finishedAt: T(3) }), ["done", "quiet"]],
  ];
  for (const [name, build, want] of cases) {
    const w = await build();
    try {
      const report = await w.run();
      const t = w.unit(report.run.runId, "ses_a").topics[0];
      assert.deepEqual([t.status, t.doneKind], want, name);
      if (want[1] === "quiet" && name.startsWith("finished")) assert.equal(t.doneAt, T(4) + 3 * DAY, "closed three days after the person's last message");
    } finally {
      w.done();
    }
  }
});

test("saved answers survive a change of planner version: the cache key is the answer's own version, so a later rule change asks for nothing again", async () => {
  const w = await modelWorld();
  try {
    // the key's formula: the ANSWER version first, never the planner's (a later planner version must not change it)
    const key = (unit, prep) => sha(ANSWER_VERSION, unit.project ?? "-", unit.root, unit.sessions, prep.people.map((h) => h.id), prep.background.map((h) => [h.id, h.bg]), prep.groups.map((g) => g.requestIds), [...prep.rById.values()].map((r) => [r.id, r.revision, r.title]));
    const unit = { project: "envie", root: "ses_x", sessions: ["ses_x"] };
    const prep = { people: [{ id: "a" }], background: [], groups: [], rById: new Map() };
    assert.equal(contentHashOf(unit, prep), key(unit, prep));
    const first = await w.run();
    assert.equal(w.calls.writer, 1);
    // the saved plan was made by another planner version, and nothing it read has been looked at again: only its answer can be re-used
    w.store.write(({ run }) => run("UPDATE topic_migration SET version = 1 WHERE run_id = ?", first.run.runId));
    w.clock.now += 25 * 3600_000;
    const second = await w.run();
    assert.notEqual(second.run.runId, first.run.runId);
    assert.equal(w.calls.writer, 1, "no new call");
    assert.deepEqual(w.unit(second.run.runId, "ses_a").topics.map((t) => t.title), ["Login work", "Pricing work"]);
    assert.equal(second.run.modelCalls, 0);
  } finally {
    w.done();
  }
});

test("a restart (a new planner over the same store) and a second pass make no model call", async () => {
  const w = await modelWorld();
  try {
    await w.run();
    assert.equal(w.calls.writer, 1);
    const again = createTopicPlanner(w.deps);
    w.clock.now += 25 * 3600_000;
    const r = await again.runToCompletion();
    assert.equal(r.finished, true);
    assert.equal(w.calls.writer, 1);
  } finally {
    w.done();
  }
});

test("no source builds topics from request groups: a conversation the model can't answer has no topic, whatever the requests say", async () => {
  const w = await modelWorld({
    writer: async () => { throw new Error("down"); },
    requests: [request("r1", "ses_a", "m1", { title: "Fix login", commits: ["c"] }), request("r2", "ses_a", "m5", { title: "Pricing" })],
  });
  try {
    const report = await w.run();
    assert.deepEqual([report.plan.totals.topics, report.plan.totals.perRequestTopics, report.plan.totals.waiting], [0, 0, 1]);
    assert.equal(JSON.stringify(w.store.unitsOfRun(report.run.runId)).includes("Fix login"), false, "no request title in any plan");
  } finally {
    w.done();
  }
});

test("the \"Earlier in …\" topic a waiting conversation becomes is closed even when work of it is still running: it shows as in progress until that ends, then as done", async () => {
  const w = await modelWorld({
    writer: null,
    sessions: [sess("ses_a", ENVIE, { title: "Envie lead dispatch" }), sess("ses_j", ENVIE)],
    requests: [request("r1", "ses_a", "m3", { title: "work", createdAt: T(15), childSessions: ["ses_j"] })],
    jobs: [{ id: "j", title: "work", childSessionID: "ses_j", parentSessionID: "ses_a", status: "running", createdAt: T(15) + 1000 }],
  });
  try {
    const report = await w.run();
    w.clock.now += 7 * DAY + 60_000;
    await w.planner.tick({ force: true });
    const t = w.store.unitsOfRun(report.run.runId).find((x) => x.plan?.root === "ses_a").plan.topics[0];
    assert.deepEqual([t.title, t.kind, t.doneKind, Number.isFinite(t.doneAt)], ["Earlier in Envie lead dispatch", "earlier", "quiet", true], "closed");
    assert.equal(t.status, "inProgress", "but its running work still shows");
  } finally {
    w.done();
  }
});

test("ten messages typed by the person is the largest conversation that is wholly one topic, titled by the conversation, with no model call; eleven needs the model", async () => {
  const chatOf = (n) => Array.from({ length: n }, (_, i) => user("ses_a", `m${i + 1}`, T(5) + i * 60_000, `step ${i + 1} of the stripe work`));
  for (const [n, whole] of [[10, true], [11, false]]) {
    const w = await makeWorld({ projects: PROJECTS, sessions: [sess("ses_a", "/w/leasebot", { title: "Stripe bank account connection for rent reconciliation" })], messages: chatOf(n), writer: async () => reply([["Stripe work", chatOf(n).map((_, i) => `m${i + 1}`)]]) });
    try {
      const report = await w.run();
      const p = w.unit(report.run.runId, "ses_a");
      if (whole) {
        assert.deepEqual([p.topics.length, p.topics[0].kind, p.topics[0].title, p.topics[0].members, p.topics[0].sourceSessions], [1, "whole", "Stripe bank account connection for rent reconciliation", [], ["ses_a"]]);
        assert.equal(w.calls.writer, 0, "no call for a whole conversation");
      } else {
        assert.equal(w.calls.writer, 1, "eleven messages ask the model");
        assert.deepEqual(p.topics.map((t) => [t.kind, t.title]), [["model", "Stripe work"]]);
      }
    } finally {
      w.done();
    }
  }
});
