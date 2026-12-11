import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, NOW, HOUR } from "./liveKit.mjs";
import { BAD_TOPIC_SENTENCE, TopicsError } from "./engine.mjs";
import { createContainerCheck, projectForFirstSend } from "./container.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};

test("a send into a topic records the membership row (reason chip, keyed by the client's message id) before anything is posted", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "msg_new", topicId: "t_a", origin: "user" });
    const row = w.live.row("ses_chat", "msg_new");
    assert.equal(row.topic_id, "t_a");
    assert.equal(row.reason, "chip");
    assert.equal(row.at, NOW);
  });
});

test("a topic that is not in this chat's project is refused with the contract sentence, and nothing is recorded", async () => {
  await run({}, async (w) => {
    w.live.createThread({ project: "other", key: "ses_other", liveSessionId: "ses_other", createdBy: "migration" });
    w.live.createTopic({ id: "t_x", project: "other", threadKey: "ses_other", title: "Elsewhere", createdBy: "manta" });
    for (const topicId of ["t_x", "t_unknown"]) {
      assert.throws(() => w.engine.validateSend({ sessionId: "ses_chat", topicId }), (e) => e instanceof TopicsError && e.message === BAD_TOPIC_SENTENCE && e.rpcStatus === 400);
      await assert.rejects(w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m", topicId, origin: "user" }), { message: BAD_TOPIC_SENTENCE });
    }
    assert.equal(w.live.row("ses_chat", "m"), null);
    w.engine.validateSend({ sessionId: "ses_chat", topicId: undefined });
  });
});

test("a send into a session that is not a project chat with a topic id is refused too", async () => {
  await run({ thread: false }, async (w) => {
    await assert.rejects(w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m", topicId: "t_a", origin: "user" }), { message: BAD_TOPIC_SENTENCE });
  });
});

test("only a person's message is recorded: other origins do nothing", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m_bg", topicId: "t_a", origin: "unknown" });
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m_bg2", origin: "schedule" });
    assert.equal(w.live.row("ses_chat", "m_bg"), null);
    assert.equal(w.live.row("ses_chat", "m_bg2"), null);
  });
});

test("the first message a person sends in a led chat of a registered project that has no project chat makes it the project chat", async () => {
  await run({ thread: false, projects: { ses_new: "envie" }, successors: { ses_first: "ses_new" } }, async (w) => {
    await w.engine.beforeSend({ sessionId: "ses_new", messageId: "m1", origin: "user" });
    const t = w.live.threads();
    assert.deepEqual(t.map((x) => [x.project, x.key, x.liveSessionId, x.createdBy]), [["envie", "ses_first", "ses_new", "first-send"]], "keyed by the chain's first session");
    assert.deepEqual(w.engine.projectChatOf("ses_new"), { slug: "envie", liveSessionId: "ses_new" });
  });
});

test("a second chat of a project that already has a project chat does not replace it", async () => {
  await run({ projects: { ses_other_chat: "envie" } }, async (w) => {
    await w.engine.beforeSend({ sessionId: "ses_other_chat", messageId: "m1", origin: "user" });
    assert.deepEqual(w.live.threads().map((x) => x.key), ["ses_chat"]);
    assert.equal(w.engine.projectChatOf("ses_other_chat"), null);
  });
});

test("a chat outside any project, or one the registry doesn't know, never becomes a project chat", async () => {
  await run({ thread: false }, async (w) => {
    await w.engine.beforeSend({ sessionId: "ses_loose", messageId: "m1", origin: "user" });
    assert.deepEqual(w.live.threads(), []);
  });
});

test("a message sent in a topic's old conversation joins that topic (reason source) and a message in the project chat with no topic stays plain", async () => {
  await run({}, async (w) => {
    w.topic("t_h", { messages: [], createdBy: "migration" });
    w.store.write((h) => h.run("INSERT INTO topic_source (session_id, topic_id, run_id) VALUES ('ses_old', 't_h', 'r')"));
    await w.engine.beforeSend({ sessionId: "ses_old", messageId: "m_new", origin: "user" });
    assert.deepEqual({ ...w.live.row("ses_old", "m_new") }, { topic_id: "t_h", reason: "source", at: NOW, run_id: null });
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m_plain", origin: "user" });
    assert.equal(w.live.row("ses_chat", "m_plain"), null);
  });
});

test("sending into a Done topic reopens it: the row is newer than the done mark and the outcome is unseen again", async () => {
  await run({}, async (w) => {
    w.topic("t_d", { messages: ["m1"], at: NOW - 5 * HOUR, doneAt: NOW - 2 * HOUR });
    w.live.markSeen("ses_chat", 1, ["t_d"], NOW - HOUR);
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m_more", topicId: "t_d", origin: "user" });
    assert.equal(w.live.topic("t_d").outcomeSeenAt, null);
    const s = (await w.engine.thread({ sessionId: "ses_chat" })).topics[0];
    assert.equal(s.status, "open");
  });
});

test("a failing record is the send's failure when it names a topic", async () => {
  await run({}, async (w) => {
    w.topic("t_a", { messages: ["m1"] });
    const real = w.live.setRow;
    w.live.setRow = () => { throw new Error("database is locked"); };
    await assert.rejects(w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m2", topicId: "t_a", origin: "user" }), /database is locked/);
    w.live.setRow = real;
  });
});

test("a chat that is not a project's first chat is looked up once a minute, not on every message", async () => {
  let asked = 0;
  await run({ thread: false }, async (w) => {
    w.deps.projectOfSession = async () => { asked++; return null; };
    w.restart();
    for (let i = 0; i < 5; i++) await w.engine.beforeSend({ sessionId: "ses_loose", messageId: `m${i}`, origin: "user" });
    assert.equal(asked, 1);
    w.clock.now += 61_000;
    await w.engine.beforeSend({ sessionId: "ses_loose", messageId: "m9", origin: "user" });
    assert.equal(asked, 2);
  });
});

test("first send: a chat in a registered folder that holds other registered projects (~/code) makes no project chat; a chat in a project inside it still does", async () => {
  const registry = [{ slug: "code", canonicalId: "path:/home/u/code", paths: [] }, { slug: "app", canonicalId: "github.com/x/app", paths: ["/home/u/code/app"] }];
  const check = createContainerCheck({ list: async () => registry });
  const folderOf = { ses_in_code: "code", ses_in_app: "app" };
  await run({ thread: false }, async (w) => {
    w.deps.projectOfSession = async (sid) => projectForFirstSend({ slug: folderOf[sid] }, check);
    w.restart();
    await w.engine.beforeSend({ sessionId: "ses_in_code", messageId: "m1", origin: "user" });
    assert.equal(w.live.threads().length, 0, "no project chat for a workspace root");
    await w.engine.beforeSend({ sessionId: "ses_in_app", messageId: "m2", origin: "user" });
    assert.deepEqual(w.live.threads().map((t) => [t.project, t.key]), [["app", "ses_in_app"]]);
  });
});
