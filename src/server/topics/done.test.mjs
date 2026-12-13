import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, NOW, HOUR } from "./liveKit.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};
const texts = (a) => (a.op === "texts" ? { texts: Object.fromEntries((a.ids ?? []).map((id) => [id, `Please fix the cut-off addresses (${id})`])) } : {});
const done = (w, over = {}) => w.engine.lead.done({ sessionId: "ses_chat", topicId: "t_a", conclusion: "Fixed and shipped.", kind: "done", ...over });
const pumped = async (w) => (await w.engine.pumpPosts(), w.rec.posts);

test("done refuses while work is running, naming who is working; nothing is closed or posted", async () => {
  await run({ jobs: [job("j1")] }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW);
    assert.deepEqual(await done(w), { ok: false, error: "Dev's task is still running" });
    assert.equal(w.live.topic("t_a").doneAt, null);
    assert.equal(w.live.post("t_a", "outcome"), null);
  });
});

test("done refuses while a question, a permission or a hold waits on the founder", async () => {
  await run({ jobs: [job("j1", { status: "done", finishedAt: NOW - HOUR })], asks: { ses_child_j1: "question" } }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.live.linkJob("j1", "t_a", NOW - 2 * HOUR);
    assert.deepEqual(await done(w), { ok: false, error: "A question is waiting on you in this topic" });
    w.state.asks.clear();
    w.live.addHold({ topicId: "t_a", kind: "ask", text: "Needs a decision", sourceRef: "bg_1" });
    assert.deepEqual(await done(w), { ok: false, error: "A question is waiting on you in this topic" });
  });
});

test("done refuses while a live card runs", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    w.state.liveCards.set("t_a", { running: true, ids: ["card_1"] });
    assert.deepEqual(await done(w), { ok: false, error: "A live check is still running in this topic" });
  });
});

test("done writes the outcome (asked = the first human quote), sets the done mark and delivers ONE outcome card to the live project chat", async () => {
  await run({ history: texts, successors: { ses_chat: "ses_next" } }, async (w) => {
    w.topic("t_a", { title: "Cut-off addresses", messages: ["m1", "m2"], at: NOW - 3 * HOUR });
    w.live.replaceLinks("t_a", "forge", [{ kind: "pr", url: "https://github.com/o/r/pull/9", label: "#9 Fix" }]);
    assert.deepEqual(await done(w), { ok: true });
    const t = w.live.topic("t_a");
    assert.deepEqual([t.doneAt, t.doneKind], [NOW, "done"]);
    const o = w.live.outcome("t_a");
    assert.deepEqual([o.asked, o.conclusion, o.started_at, o.ended_at], ["Please fix the cut-off addresses (m1)", "Fixed and shipped.", NOW - 3 * HOUR, NOW]);
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1);
    const { sid, body } = w.rec.posts[0];
    assert.equal(sid, "ses_next", "posted to the live session of the chat");
    assert.equal(body.resume, false, "the card starts no model turn");
    assert.equal(body.delivery, "steer", "and is part of the next run's input, not a queued turn of its own");
    assert.deepEqual(body.metadata, { source: "manta", manta: { kind: "topic-outcome", topicId: "t_a" } });
    assert.match(body.id, /^msg_/);
    assert.equal(w.live.post("t_a", "outcome").state, "posted");
    assert.equal(w.live.outcome("t_a").posted_message_id, body.id);
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1, "exactly once");
    const s = (await w.engine.thread({ sessionId: "ses_chat" })).topics[0];
    assert.equal(s.status, "done");
    assert.equal(s.outcome.messageId, body.id);
    assert.deepEqual(s.outcome.links.map((l) => l.url), ["https://github.com/o/r/pull/9"]);
  });
});

test("Manta's Done inside its own running turn posts the card from the tool call: awaited, once, steer + resume:false, no pump needed", async () => {
  await run({ history: texts, running: ["ses_chat"] }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    const r = await done(w);
    assert.deepEqual(r, { ok: true });
    assert.equal(w.rec.posts.length, 1, "posted before the tool call returned, though the turn is running");
    const { sid, body } = w.rec.posts[0];
    assert.equal(sid, "ses_chat");
    assert.equal(body.delivery, "steer");
    assert.equal(body.resume, false);
    assert.equal(w.live.post("t_a", "outcome").message_id, body.id, "the id minted before the send");
    assert.equal(w.live.post("t_a", "outcome").state, "posted");
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1, "exactly once");
  });
});

test("a Done whose in-turn post fails still succeeds; the retry is held while the turn runs, then posted once with the same id", async () => {
  await run({ history: texts, running: ["ses_chat"], postFails: 1 }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    assert.deepEqual(await done(w), { ok: true });
    assert.equal(w.rec.posts.length, 0, "the in-turn attempt failed");
    const minted = w.live.post("t_a", "outcome");
    assert.deepEqual([minted.state, minted.attempts], ["pending", 1]);
    w.clock.now += 60_000;
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 0, "the retry is not in a tool call: held while a turn runs");
    assert.deepEqual([w.live.post("t_a", "outcome").state, w.live.post("t_a", "outcome").attempts], ["pending", 1], "held, no attempt used");
    w.state.running.clear();
    w.clock.now += 60_000;
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1);
    assert.equal(w.rec.posts[0].body.id, minted.message_id);
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1, "exactly once");
  });
});

const hold = () => {
  let release;
  const gate = new Promise((r) => (release = r));
  return { gate, release };
};

test("a post that never answers does not hold Done: it returns ok within the limit; the card is posted exactly once when the post finally answers; the sweep does not send it meanwhile", async () => {
  await run({ history: texts, running: ["ses_chat"] }, async (w) => {
    w.deps.inTurnPostLimitMs = 40;
    const { gate, release } = hold();
    w.state.postGate = gate;
    w.topic("t_a", { messages: ["m1"] });
    const t0 = Date.now();
    assert.deepEqual(await done(w), { ok: true });
    assert.ok(Date.now() - t0 < 1000, "returned at the limit, not when the post answers");
    assert.equal(w.live.topic("t_a").doneKind, "done", "closed either way");
    assert.equal(w.live.post("t_a", "outcome").state, "pending", "not posted yet");
    await w.engine.pumpPosts(); // the sweep, while the first send is still in flight: must not send a second copy
    w.clock.now += 60_000;
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 0);
    release();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.rec.posts.length, 1, "the late post lands once");
    assert.equal(w.live.post("t_a", "outcome").state, "posted");
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1, "exactly once");
  });
});

test("a Done whose post answers late with a failure: Done had already succeeded; the sweep retries under the hold and posts once with the same id", async () => {
  await run({ history: texts, running: ["ses_chat"] }, async (w) => {
    w.deps.inTurnPostLimitMs = 30;
    const { gate, release } = hold();
    w.state.postGate = gate;
    w.topic("t_a", { messages: ["m1"] });
    assert.deepEqual(await done(w), { ok: true });
    const minted = w.live.post("t_a", "outcome").message_id;
    w.state.postGate = null;
    w.state.postFails = 1; // the slow send, once it answers, fails
    release();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([w.live.post("t_a", "outcome").state, w.live.post("t_a", "outcome").attempts], ["pending", 1]);
    w.clock.now += 60_000;
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 0, "the retry is held while the turn runs");
    w.state.running.clear();
    w.clock.now += 60_000;
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1);
    assert.equal(w.rec.posts[0].body.id, minted);
  });
});

test("a Done whose conversation is not the one running the tool (it moved on to a successor) keeps the hold", async () => {
  await run({ history: texts, running: ["ses_next"], successors: { ses_chat: "ses_next" } }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    assert.deepEqual(await done(w), { ok: true });
    await w.engine.pumpPosts(); // let the attempt the close started end, so the next pump is a fresh one
    assert.equal(w.rec.posts.length, 0, "the running conversation is not the caller's: held");
    w.state.running.clear();
    w.clock.now += 60_000;
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1);
    assert.equal(w.rec.posts[0].sid, "ses_next");
  });
});

test("a kind other than done / stopped, an empty conclusion, or a topic of another chat is refused with a sentence", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    assert.equal((await done(w, { kind: "quiet" })).ok, false);
    assert.equal((await done(w, { conclusion: "  " })).ok, false);
    assert.deepEqual(await done(w, { topicId: "t_nope" }), { ok: false, error: "That topic isn't in this chat." });
    assert.deepEqual(await done(w, { sessionId: "ses_nowhere" }), { ok: false, error: "This chat isn't sorted into topics." });
    assert.equal((await done(w, { kind: "stopped" })).ok, true);
    assert.equal(w.live.topic("t_a").doneKind, "stopped");
    assert.deepEqual(await done(w), { ok: false, error: "This topic is already done." });
  });
});

test("exactly once across a restart between 'minted' and 'posted': the same id is sent, once", async () => {
  await run({ history: texts, postFails: 1 }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    assert.equal((await done(w)).ok, true);
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 0, "the first attempt failed");
    const minted = w.live.post("t_a", "outcome");
    assert.deepEqual([minted.state, minted.attempts], ["pending", 1]);
    assert.ok(minted.next_at > NOW, "back-off");
    const again = w.restart();
    await again.pumpPosts();
    assert.equal(w.rec.posts.length, 0, "not due yet");
    w.clock.now += 60_000;
    await again.pumpPosts();
    assert.equal(w.rec.posts.length, 1);
    assert.equal(w.rec.posts[0].body.id, minted.message_id, "the id minted before the first attempt");
    await again.pumpPosts();
    assert.equal(w.rec.posts.length, 1);
  });
});

test("a delivery the box can never make (the conversation is gone) is marked failed and logged, not retried forever", async () => {
  await run({ postFails: "gone" }, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    await done(w);
    await w.engine.pumpPosts();
    assert.equal(w.live.post("t_a", "outcome").state, "failed");
    assert.ok(w.rec.logs.some((l) => /not delivered/.test(l)));
    w.clock.now += DAYS();
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 0);
  });
});
const DAYS = () => 24 * HOUR;

test("reopen and a new Done posts a NEW card with its own id; each Done has one", async () => {
  await run({ history: texts }, async (w) => {
    w.topic("t_a", { messages: ["m1"], at: NOW - 5 * HOUR });
    await done(w);
    await w.engine.pumpPosts();
    w.clock.now += 2 * HOUR;
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m_more", topicId: "t_a", origin: "user" });
    w.clock.now += HOUR;
    assert.equal((await done(w, { conclusion: "Done again." })).ok, true);
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 2);
    assert.notEqual(w.rec.posts[0].body.id, w.rec.posts[1].body.id);
  });
});

test("a migrated topic never posts an outcome card: the migration writes no post, and its outcome has no message", async () => {
  await run({}, async (w) => {
    w.topic("t_m", { messages: [], createdBy: "migration", doneAt: NOW - 5 * DAYS(), doneKind: "quiet" });
    w.store.write((h) => h.run("INSERT INTO topic_outcome (topic_id, asked, conclusion, started_at, ended_at, links, posted_message_id, source) VALUES ('t_m','q','c',1,2,'[]',NULL,'migration')"));
    await w.engine.sweep();
    assert.equal(w.rec.posts.length, 0);
    assert.equal(w.live.post("t_m", "outcome"), null);
    const s = (await w.engine.thread({ sessionId: "ses_chat" })).topics.find((x) => x.id === "t_m");
    assert.equal(s.outcome.messageId, null);
  });
});
