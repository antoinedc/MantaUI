import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTopicChannels } from "./channels.mjs";
import { makeLive, NOW } from "./liveKit.mjs";

test("with no engine wired (an older box, a test) every channel answers 'not supported' instead of failing", async () => {
  const c = buildTopicChannels(null);
  assert.deepEqual(Object.keys(c).sort(), ["topics:list", "topics:membership", "topics:move", "topics:seen", "topics:thread", "topics:undo-move"]);
  assert.deepEqual(await c["topics:thread"]({ sessionId: "s" }), { supported: false });
  assert.deepEqual(await c["topics:seen"]({}), { ok: true });
  assert.equal((await c["topics:move"]({})).ok, false);
});

test("the six channels reach the engine with the contract's payloads", async () => {
  const w = makeLive();
  try {
    const c = buildTopicChannels(w.engine);
    w.topic("t_a", { messages: ["m1"] });
    assert.equal((await c["topics:thread"]({ sessionId: "ses_chat" })).topics[0].id, "t_a");
    assert.deepEqual((await c["topics:membership"]({ sessionId: "ses_chat" })).messages, { m1: "t_a" });
    assert.deepEqual(await c["topics:list"]({ sessionId: "ses_chat", include: "older" }), { supported: true, topics: [] });
    const moved = await c["topics:move"]({ sessionId: "ses_chat", messageId: "m1", toTopicId: null });
    assert.equal(moved.ok, true);
    assert.deepEqual(await c["topics:undo-move"]({ undoToken: moved.undoToken }), { ok: true });
    assert.deepEqual(await c["topics:seen"]({ sessionId: "ses_chat", at: NOW }), { ok: true });
  } finally {
    w.close();
  }
});

test("a failure is logged on the box and the caller gets one safe sentence — never a path or an errno", async () => {
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    const engine = { thread: async () => { throw Object.assign(new Error("EACCES: /home/u/.manta/topics/state.sqlite"), { code: "EACCES" }); } };
    const c = buildTopicChannels(engine);
    await assert.rejects(c["topics:thread"]({ sessionId: "s" }), (e) => e.message === "Couldn't read the topics just now." && e.rpcStatus === 500 && !/EACCES|sqlite/.test(e.message));
    assert.ok(warns.some((w) => /EACCES/.test(w)));
  } finally {
    console.warn = realWarn;
  }
});

test("a safe error (a refused topic) passes through with its sentence", async () => {
  const w = makeLive();
  try {
    const c = buildTopicChannels({ thread: async () => { const { TopicsError } = await import("./engine.mjs"); throw new TopicsError("That topic isn't in this chat any more"); } });
    await assert.rejects(c["topics:thread"]({}), { message: "That topic isn't in this chat any more", rpcStatus: 400 });
  } finally {
    w.close();
  }
});
