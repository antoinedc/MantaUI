import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHandlers } from "./rpc.mjs";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { TopicsError } from "./topics/engine.mjs";

test("a box with no topics engine answers every topics channel as 'not supported', so the client draws the plain chat", async () => {
  const h = buildHandlers(stubRpcDeps({ oc: {} }));
  assert.deepEqual(await h["topics:thread"]({ sessionId: "s" }), { supported: false });
  assert.deepEqual(await h["topics:membership"]({ sessionId: "s" }), { supported: false });
});

test("the topics channels are served from the engine", async () => {
  const live = { thread: async ({ sessionId }) => ({ supported: true, sessionId }), seen: () => ({ ok: true }) };
  const h = buildHandlers(stubRpcDeps({ oc: {}, topics: { live } }));
  assert.deepEqual(await h["topics:thread"]({ sessionId: "ses_1" }), { supported: true, sessionId: "ses_1" });
  assert.deepEqual(await h["topics:seen"]({ sessionId: "ses_1", at: 1 }), { ok: true });
});

test("a send naming a topic that isn't in the chat is refused BEFORE anything is posted, with the contract's sentence", async () => {
  const sent = [];
  const live = { validateSend: ({ topicId }) => { if (topicId === "top_bad") throw new TopicsError("That topic isn't in this chat any more"); } };
  const h = buildHandlers(stubRpcDeps({ oc: { sendPrompt: async (i) => { sent.push(i); return { ok: true }; } }, topics: { live } }));
  await assert.rejects(h["opencode:prompt"]({ sessionId: "ses_1", text: "hi", topicId: "top_bad" }), { message: "That topic isn't in this chat any more", rpcStatus: 400 });
  assert.deepEqual(sent, [], "nothing posted");
  await h["opencode:prompt"]({ sessionId: "ses_1", text: "hi", topicId: "top_ok", messageID: "msg_1" });
  assert.deepEqual([sent[0].topicId, sent[0].origin], ["top_ok", "user"], "the topic travels with the send to the chokepoint");
  await h["opencode:prompt"]({ sessionId: "ses_1", text: "plain" });
  assert.equal(sent[1].topicId, undefined);
});
