import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, NOW, HOUR, DAY } from "./liveKit.mjs";
import { NOT_UNDOABLE_SENTENCE, BAD_TOPIC_SENTENCE } from "./engine.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};

test("topics:thread on a session the box can't place answers { supported: false }, not an error", async () => {
  await run({}, async (w) => {
    assert.deepEqual(await w.engine.thread({ sessionId: "ses_unknown" }), { supported: false });
    assert.deepEqual(await w.engine.thread({}), { supported: false });
    assert.deepEqual(await w.engine.membership({ sessionId: "ses_unknown" }), { supported: false });
    assert.deepEqual(await w.engine.list({ sessionId: "ses_unknown", include: "older" }), { supported: false });
  });
});

test("topics:thread has exactly the contract's shape for an open topic, with its anchor and message count", async () => {
  await run({}, async (w) => {
    w.topic("top_a", { title: "Fix cut-off addresses", messages: ["msg_1", "msg_2"], at: NOW - 3 * HOUR });
    const t = await w.engine.thread({ sessionId: "ses_chat" });
    assert.deepEqual(t, {
      supported: true,
      revision: t.revision,
      project: { slug: "envie", name: "Envie" },
      isProjectChat: true,
      liveSessionId: "ses_chat",
      topics: [
        {
          id: "top_a", title: "Fix cut-off addresses", status: "open", older: false, doneKind: null, createdAt: NOW - 3 * HOUR, updatedAt: NOW - 3 * HOUR + 1, doneAt: null,
          createdBy: "manta", anchorMessageId: "msg_1", source: null, startedFrom: null, waiting: null, work: [], messageCount: 2, outcome: null, liveCardIds: [],
        },
      ],
      olderCount: 0,
      sinceYouWereHere: null,
    });
    assert.ok(t.revision > 0);
  });
});

test("status follows the spec order from live facts: waiting beats in progress beats done beats open", async () => {
  const jobs = [
    job("run", { childSessionID: "ses_run" }),
    job("ask", { childSessionID: "ses_ask" }),
    job("bad", { status: "failed", finishedAt: NOW - HOUR }),
    job("fine", { status: "done", finishedAt: NOW - HOUR }),
  ];
  await run({ jobs, asks: { ses_ask: "permission" } }, async (w) => {
    for (const id of ["t_open", "t_run", "t_ask", "t_bad", "t_done", "t_fine"]) w.topic(id, { messages: [`m_${id}`], at: NOW - 6 * HOUR });
    w.live.linkJob("run", "t_run", NOW - HOUR);
    w.live.linkJob("ask", "t_ask", NOW - HOUR);
    w.live.linkJob("bad", "t_bad", NOW - HOUR);
    w.live.linkJob("fine", "t_fine", NOW - HOUR);
    w.live.setDone({ id: "t_done", at: NOW - 2 * HOUR, kind: "done" });
    w.live.setDone({ id: "t_fine", at: NOW - 30 * 60_000, kind: "done" });
    const t = await w.engine.thread({ sessionId: "ses_chat" });
    const by = Object.fromEntries(t.topics.map((x) => [x.id, x]));
    assert.equal(by.t_open.status, "open");
    assert.equal(by.t_run.status, "inProgress");
    assert.equal(by.t_ask.status, "waiting");
    assert.deepEqual(by.t_ask.waiting, { kind: "permission", sessionId: "ses_ask", text: '"Task ask" needs your OK', workKey: "ask" }, "a task's own session asks: the line names the task");
    assert.equal(by.t_bad.status, "waiting", "the last piece of work failed and nothing has run since");
    assert.equal(by.t_bad.waiting.kind, "failed");
    assert.equal(by.t_done.status, "done");
    assert.equal(by.t_done.doneKind, "done");
    assert.equal(by.t_fine.status, "done", "work that ended fine and a done mark after it");
    // a job ending and a question appearing change the answer on the next read: nothing is stored
    w.state.jobs[0] = job("run", { childSessionID: "ses_run", status: "done", finishedAt: NOW });
    w.state.asks.set("ses_ask", "question");
    w.clock.now += 5000;
    const again = Object.fromEntries((await w.engine.thread({ sessionId: "ses_chat" })).topics.map((x) => [x.id, x]));
    assert.equal(again.t_run.status, "open", "the work ended fine and nothing is waiting");
    assert.equal(again.t_ask.waiting.kind, "question", "the ask changed kind");
  });
});

test("a running turn belongs to the topic of the message the person sent last (plain chat: no topic)", async () => {
  await run({ running: ["ses_chat"] }, async (w) => {
    w.topic("t_a", { messages: ["m1"], at: NOW - 5 * HOUR });
    w.topic("t_b", { messages: ["m2"], at: NOW - 4 * HOUR });
    const statuses = async () => {
      w.clock.now += 5000; // past the short read cache
      return Object.fromEntries((await w.engine.thread({ sessionId: "ses_chat" })).topics.map((x) => [x.id, x.status]));
    };
    assert.deepEqual(await statuses(), { t_a: "open", t_b: "inProgress" }, "nothing sent yet: the newest member message's topic");
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m3", topicId: "t_a", origin: "user" });
    assert.deepEqual(await statuses(), { t_a: "inProgress", t_b: "open" }, "sent into topic A");
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m4", topicId: null, origin: "user" });
    assert.deepEqual(await statuses(), { t_a: "open", t_b: "open" }, "a plain-chat message afterwards: the turn is nobody's topic");
  });
});

test("work is attributed from the floor's links, titled with displayTitle (never the slug), running first, newest ended after", async () => {
  const jobs = [
    job("old", { status: "done", finishedAt: NOW - 3 * HOUR, startedAt: NOW - 4 * HOUR, title: "Earlier work", completionMessageId: "msg_res", completionDelivery: "delivered" }),
    job("live", { title: "", name: "fix-cut-off-addresses", prompt: "Fix the cut-off addresses in the exports", startedAt: NOW - HOUR }),
    job("late", { status: "failed", finishedAt: NOW - HOUR, startedAt: NOW - 2 * HOUR }),
    job("other", { parentSessionID: "ses_elsewhere" }),
  ];
  await run({ jobs }, async (w) => {
    w.topic("t_a", { messages: ["m1"], at: NOW - 6 * HOUR });
    for (const id of ["old", "live", "late"]) w.live.linkJob(id, "t_a", NOW - 4 * HOUR);
    const [s] = (await w.engine.thread({ sessionId: "ses_chat" })).topics;
    assert.deepEqual(s.work.map((x) => x.key), ["live", "late", "old"]);
    assert.equal(s.work[0].state, "running");
    assert.notEqual(s.work[0].title, "fix-cut-off-addresses", "a slug is never a title");
    assert.match(s.work[0].title, /cut-off addresses/i);
    assert.deepEqual({ ...s.work[2] }, { key: "old", sessionId: "ses_child_old", title: "Earlier work", agent: "Dev", model: null, state: "done", startedAt: NOW - 4 * HOUR, endedAt: NOW - 3 * HOUR, resultMessageId: "msg_res" });
    assert.equal(s.work.find((x) => x.key === "other"), undefined);
  });
});

test("a follow-up round supersedes the earlier record: one work item, the newest round", async () => {
  const jobs = [job("r1", { status: "done", finishedAt: NOW - 2 * HOUR, supersededBy: "r2" }), job("r2", { status: "running" })];
  await run({ jobs }, async (w) => {
    w.topic("t_a", { messages: ["m1"], at: NOW - 6 * HOUR });
    w.live.linkJob("r1", "t_a", NOW - 3 * HOUR);
    const [s] = (await w.engine.thread({ sessionId: "ses_chat" })).topics;
    assert.deepEqual(s.work.map((x) => [x.key, x.state]), [["r2", "running"]]);
    assert.equal(s.status, "inProgress");
  });
});

test("a done topic carries its outcome and links; reopening by a newer member message drops the outcome and the done mark", async () => {
  await run({}, async (w) => {
    w.topic("t_d", { messages: ["m1"], at: NOW - 5 * HOUR });
    w.live.saveOutcome({ id: "t_d", asked: "Fix it", conclusion: "Fixed.", startedAt: NOW - 5 * HOUR, endedAt: NOW - HOUR, links: [] });
    w.live.replaceLinks("t_d", "forge", [{ kind: "pr", url: "https://github.com/o/r/pull/7", label: "#7 Fix" }]);
    w.live.setDone({ id: "t_d", at: NOW - HOUR, kind: "done" });
    let [s] = (await w.engine.thread({ sessionId: "ses_chat" })).topics;
    assert.equal(s.status, "done");
    assert.deepEqual(s.outcome, { asked: "Fix it", conclusion: "Fixed.", startedAt: NOW - 5 * HOUR, endedAt: NOW - HOUR, links: [{ kind: "pr", url: "https://github.com/o/r/pull/7", label: "#7 Fix", source: "forge" }], messageId: null });
    w.clock.now += 3000;
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m_new", topicId: "t_d", origin: "user" });
    w.clock.now += 3000;
    [s] = (await w.engine.thread({ sessionId: "ses_chat" })).topics;
    assert.equal(s.status, "open", "writing reopens, by fact");
    assert.equal(s.outcome, null);
    assert.equal(s.doneAt, null);
  });
});

test("a topic whose outcome was seen two days ago is Older: out of the active list, counted, and returned by topics:list", async () => {
  await run({}, async (w) => {
    w.topic("t_old", { messages: ["m1"], at: NOW - 6 * DAY, doneAt: NOW - 5 * DAY });
    w.topic("t_new", { messages: ["m2"], at: NOW - HOUR });
    w.live.markSeen("ses_chat", NOW, ["t_old"], NOW - 3 * DAY);
    const t = await w.engine.thread({ sessionId: "ses_chat" });
    assert.deepEqual(t.topics.map((x) => x.id), ["t_new"]);
    assert.equal(t.olderCount, 1);
    const l = await w.engine.list({ sessionId: "ses_chat", include: "older" });
    assert.deepEqual(l.topics.map((x) => [x.id, x.older]), [["t_old", true]]);
  });
});

test("the anchor is the topic's first member message in the live chat; membership lists explicit rows, source sessions, cards, suggestions and promotions", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m_first", "m_second"], at: NOW - 5 * HOUR });
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_plain", topicId: "", reason: "moved", at: NOW });
    w.live.addCard({ assistantMessageId: "a_1", sessionId: "ses_chat", topicId: "t_a", movedCount: 2, at: NOW });
    w.live.addSuggestion({ assistantMessageId: "a_2", sessionId: "ses_chat", userMessageId: "m_x", topicId: "t_a", at: NOW });
    const m = await w.engine.membership({ sessionId: "ses_chat" });
    assert.deepEqual({ ...m, revision: 0 }, {
      supported: true, revision: 0, sessionTopic: null,
      messages: { m_first: "t_a", m_second: "t_a" },
      suggestions: { a_2: { topicId: "t_a", userMessageId: "m_x" } },
      promotions: { a_1: { topicId: "t_a", movedCount: 2 } },
      cards: { a_1: "t_a" },
    });
    assert.equal((await w.engine.thread({ sessionId: "ses_chat" })).topics[0].anchorMessageId, "m_first");
  });
});

test("a conversation that is the history of a topic is a source: the thread answers for it, with its title and the topic's `source`", async () => {
  await run({}, async (w) => {
    w.topic("t_h", { title: "Old billing work", messages: [], createdBy: "migration" });
    w.store.write((h) => h.run("INSERT INTO topic_source (session_id, topic_id, run_id) VALUES ('ses_old', 't_h', 'run_1')"));
    const t = await w.engine.thread({ sessionId: "ses_old" });
    assert.equal(t.supported, true);
    assert.equal(t.isProjectChat, false);
    assert.equal(t.liveSessionId, "ses_chat");
    assert.deepEqual(t.topics[0].source, { sessionId: "ses_old", title: "Old conversation" });
    assert.equal((await w.engine.membership({ sessionId: "ses_old" })).sessionTopic, "t_h");
  });
});

test("since you were here: null when nothing was ever seen; the first message that is not the founder's after the last visit otherwise", async () => {
  await run({ history: (a) => (a.op === "firstAfter" ? { first: a.at < NOW - 2 * HOUR ? { id: "msg_job_result", at: NOW - HOUR } : null } : {}) }, async (w) => {
    assert.equal((await w.engine.thread({ sessionId: "ses_chat" })).sinceYouWereHere, null, "never seen: no divider");
    w.live.markSeen("ses_chat", NOW - 4 * HOUR);
    assert.deepEqual((await w.engine.thread({ sessionId: "ses_chat" })).sinceYouWereHere, { at: NOW - 4 * HOUR, firstMessageId: "msg_job_result" });
    w.live.markSeen("ses_chat", NOW - HOUR);
    assert.equal((await w.engine.thread({ sessionId: "ses_chat" })).sinceYouWereHere, null, "only the founder's own messages after it: nothing new");
    assert.ok(w.rec.history.every((h) => h.op === "firstAfter"), "one bounded read, no history on the thread path otherwise");
  });
});

test("a history read that fails leaves the divider out and the thread readable", async () => {
  await run({ history: () => { throw new Error("db busy"); } }, async (w) => {
    w.live.markSeen("ses_chat", NOW - HOUR);
    const t = await w.engine.thread({ sessionId: "ses_chat" });
    assert.equal(t.supported, true);
    assert.equal(t.sinceYouWereHere, null);
  });
});

test("topics:seen is monotonic and marks the named outcomes seen once", async () => {
  await run({}, async (w) => {
    w.topic("t_d", { messages: ["m1"], doneAt: NOW - HOUR });
    w.topic("t_o", { messages: ["m2"] });
    w.engine.seen({ sessionId: "ses_chat", at: 5000, outcomeTopicIds: ["t_d", "t_o"] });
    assert.equal(w.live.threadByKey("ses_chat").lastSeenAt, 5000);
    w.engine.seen({ sessionId: "ses_chat", at: 3000 });
    assert.equal(w.live.threadByKey("ses_chat").lastSeenAt, 5000, "never moves back");
    const seenAt = w.live.topic("t_d").outcomeSeenAt;
    assert.ok(seenAt != null);
    assert.equal(w.live.topic("t_o").outcomeSeenAt, null, "a topic that isn't done has no outcome to see");
    w.clock.now += 1000;
    w.engine.seen({ sessionId: "ses_chat", at: 6000, outcomeTopicIds: ["t_d"] });
    assert.equal(w.live.topic("t_d").outcomeSeenAt, seenAt, "set only if unset");
    assert.deepEqual(w.engine.seen({ sessionId: "ses_unknown", at: 1 }), { ok: true });
  });
});

test("move: a user message goes to another topic, assistants follow by derivation, undo restores the exact previous row once", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"], at: NOW - 5 * HOUR });
    w.topic("t_b", { messages: ["m2"], at: NOW - 4 * HOUR });
    const before = w.live.row("ses_chat", "m1");
    const r = await w.engine.move({ sessionId: "ses_chat", messageId: "m1", toTopicId: "t_b" });
    assert.equal(r.ok, true);
    assert.equal(r.fromTopicId, "t_a");
    assert.equal(r.toTopicId, "t_b");
    assert.equal(w.live.row("ses_chat", "m1").topic_id, "t_b");
    assert.equal(w.live.row("ses_chat", "m1").reason, "moved");
    assert.deepEqual(w.engine.undoMove({ undoToken: r.undoToken }), { ok: true });
    assert.deepEqual({ ...w.live.row("ses_chat", "m1") }, { ...before }, "the exact previous row");
    assert.deepEqual(w.engine.undoMove({ undoToken: r.undoToken }), { ok: false, error: NOT_UNDOABLE_SENTENCE }, "a second undo is refused");
  });
});

test("move to plain chat writes an empty row (it beats a source session's derived topic); undo of a move that had no row removes the row", async () => {
  await run({}, async (w) => {
    w.topic("t_h", { messages: [], createdBy: "migration" });
    w.store.write((h) => h.run("INSERT INTO topic_source (session_id, topic_id, run_id) VALUES ('ses_old', 't_h', 'run_1')"));
    assert.equal(w.engine.topicOfMessage("ses_old", "m_old"), "t_h", "derived from the source session");
    const r = await w.engine.move({ sessionId: "ses_old", messageId: "m_old", toTopicId: null });
    assert.deepEqual([r.ok, r.fromTopicId, r.toTopicId], [true, "t_h", null]);
    assert.equal(w.engine.topicOfMessage("ses_old", "m_old"), null);
    assert.equal(Object.keys((await w.engine.membership({ sessionId: "ses_old" })).messages).length, 0, "plain chat is not listed");
    assert.equal(w.engine.undoMove({ undoToken: r.undoToken }).ok, true);
    assert.equal(w.live.row("ses_old", "m_old"), null);
    assert.equal(w.engine.topicOfMessage("ses_old", "m_old"), "t_h");
  });
});

test("move into a Done topic reopens it by fact; undo puts it back to done and restores the seen mark", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"], at: NOW - 5 * HOUR });
    w.topic("t_d", { messages: ["m2"], at: NOW - 4 * HOUR, doneAt: NOW - 3 * HOUR });
    w.live.markSeen("ses_chat", 1, ["t_d"], NOW - HOUR);
    const r = await w.engine.move({ sessionId: "ses_chat", messageId: "m1", toTopicId: "t_d" });
    assert.equal(w.live.topic("t_d").outcomeSeenAt, null, "unseen again: it leaves Older");
    let s = (await w.engine.thread({ sessionId: "ses_chat" })).topics.find((x) => x.id === "t_d");
    assert.equal(s.status, "open");
    assert.equal(w.engine.undoMove({ undoToken: r.undoToken }).ok, true);
    assert.equal(w.live.topic("t_d").outcomeSeenAt, NOW - HOUR);
    w.clock.now += 3000;
    s = (await w.engine.thread({ sessionId: "ses_chat" })).topics.find((x) => x.id === "t_d");
    assert.equal(s.status, "done");
  });
});

test("move refuses another project's topic, an unknown session, a message that isn't the person's, and an undo token older than 24 hours", async () => {
  await run({ isUserMessage: async (_s, m) => m !== "m_assistant" }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.createThread({ project: "other", key: "ses_other", liveSessionId: "ses_other", createdBy: "migration" });
    w.live.createTopic({ id: "t_x", project: "other", threadKey: "ses_other", title: "Elsewhere", createdBy: "manta" });
    assert.deepEqual(await w.engine.move({ sessionId: "ses_chat", messageId: "m1", toTopicId: "t_x" }), { ok: false, error: BAD_TOPIC_SENTENCE });
    assert.equal((await w.engine.move({ sessionId: "ses_nowhere", messageId: "m1", toTopicId: "t_a" })).ok, false);
    assert.equal((await w.engine.move({ sessionId: "ses_chat", messageId: "m_assistant", toTopicId: "t_a" })).ok, false);
    const r = await w.engine.move({ sessionId: "ses_chat", messageId: "m1", toTopicId: null });
    w.clock.now += 25 * HOUR;
    assert.deepEqual(w.engine.undoMove({ undoToken: r.undoToken }), { ok: false, error: NOT_UNDOABLE_SENTENCE });
    assert.deepEqual(w.engine.undoMove({ undoToken: "undo_nope" }), { ok: false, error: NOT_UNDOABLE_SENTENCE });
  });
});

test("a change announces itself with one coalesced hint naming the project chat's lineage and the sources of its topics", async () => {
  await run({ successors: { ses_chat: "ses_chat2" } }, async (w) => {
    w.live.createTopic({ id: "t_h", project: "envie", threadKey: "ses_chat", title: "History", createdBy: "migration" });
    w.store.write((h) => h.run("INSERT INTO topic_source (session_id, topic_id, run_id) VALUES ('ses_old', 't_h', 'r')"));
    w.rec.hints.length = 0;
    w.live.touch("t_h", NOW + 1);
    w.live.touch("t_h", NOW + 2);
    w.live.setTitle("t_h", "Renamed");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(w.rec.hints.length, 1, "three writes, one hint");
    assert.equal(w.rec.hints[0].kind, "topics.updated");
    assert.deepEqual([...w.rec.hints[0].payload.sessionIds].sort(), ["ses_chat", "ses_chat2", "ses_old"]);
    w.live.touch("t_h", NOW + 3);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.rec.hints.length, 1, "a second change right after waits for the interval");
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(w.rec.hints.length, 2);
  });
});

test("the project chat's live session follows its handoff chain", async () => {
  await run({ successors: { ses_chat: "ses_next" } }, async (w) => {
    assert.equal((await w.engine.thread({ sessionId: "ses_chat" })).liveSessionId, "ses_next");
    assert.equal((await w.engine.thread({ sessionId: "ses_next" })).isProjectChat, true);
    w.engine.onConversationReplaced("ses_chat", "ses_next");
    assert.equal(w.live.threadByKey("ses_chat").liveSessionId, "ses_next");
    assert.deepEqual(w.engine.projectChatOf("ses_chat"), { slug: "envie", liveSessionId: "ses_next" });
  });
});

test("lineageOf lists every session of the project chat the given one belongs to; another chat of the project, a topic's old source and a stranger belong to none", async () => {
  await run({ successors: { ses_chat: "ses_next" }, projects: { ses_other_chat: "envie" } }, async (w) => {
    w.live.createTopic({ id: "t_h", project: "envie", threadKey: "ses_chat", title: "History", createdBy: "migration" });
    w.store.write((h) => h.run("INSERT INTO topic_source (session_id, topic_id, run_id) VALUES ('ses_old', 't_h', 'r')"));
    w.engine.onConversationReplaced("ses_next", "ses_cleared"); // a /clear: the live session moves to the new one, the old stay in the lineage
    for (const sid of ["ses_chat", "ses_next", "ses_cleared"]) assert.deepEqual([...w.engine.lineageOf(sid)].sort(), ["ses_chat", "ses_cleared", "ses_next"], sid);
    for (const sid of ["ses_other_chat", "ses_old", "ses_nobody", undefined]) assert.deepEqual(w.engine.lineageOf(sid), [], String(sid));
  });
});

test("a live card keeps its topic in progress, and its ids are listed", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.state.liveCards.set("t_a", { running: true, ids: ["card_1"] });
    const [s] = (await w.engine.thread({ sessionId: "ses_chat" })).topics;
    assert.equal(s.status, "inProgress");
    assert.deepEqual(s.liveCardIds, ["card_1"]);
  });
});

test("topicBrief is facts in at most 2 KB; a missing topic is null", async () => {
  await run({ jobs: [job("j1")] }, async (w) => {
    w.topic("t_a", { title: "Billing export", messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW);
    w.live.saveNote("t_a", { asked: "x".repeat(900), whereItStood: "y".repeat(900) });
    for (let i = 0; i < 9; i++) w.live.replaceLinks("t_a", "report", Array.from({ length: 5 }, (_, k) => ({ kind: "url", url: `https://example.com/${i}/${k}/${"z".repeat(300)}`, label: "l" })));
    const b = await w.engine.topicBrief("t_a");
    assert.equal(b.title, "Billing export");
    assert.equal(b.status, "inProgress");
    assert.deepEqual(b.openWork, ["Dev: Task j1"]);
    assert.ok(JSON.stringify(b).length <= 2048, `${JSON.stringify(b).length}`);
    assert.equal(await w.engine.topicBrief("t_missing"), null);
  });
});
