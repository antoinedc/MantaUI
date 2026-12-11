import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { buildHandlers, handleRpcRequest } from "./rpc.mjs";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { TopicsError } from "./topics/engine.mjs";

async function rpc(handlers, channel, args) {
  const req = new EventEmitter();
  req.headers = {};
  let status;
  const response = new Promise((resolve) => {
    handleRpcRequest(handlers, channel, req, { writeHead: (s) => { status = s; }, end: (data) => resolve({ status, body: JSON.parse(String(data)) }) });
  });
  req.emit("data", JSON.stringify({ args }));
  req.emit("end");
  return response;
}

test("a box with no topics engine answers every topics channel as 'not supported', so the client draws the plain chat", async () => {
  const h = buildHandlers(stubRpcDeps({ oc: {} }));
  assert.deepEqual((await rpc(h, "topics:thread", [{ sessionId: "s" }])).body.result, { supported: false });
  assert.deepEqual((await rpc(h, "topics:membership", [{ sessionId: "s" }])).body.result, { supported: false });
});

test("the topics channels are served from the engine, over the real /rpc dispatcher", async () => {
  const live = { thread: async ({ sessionId }) => ({ supported: true, sessionId }), list: async () => ({ supported: true, topics: [] }), membership: () => ({ supported: false }), move: async () => ({ ok: true }), undoMove: () => ({ ok: true }), seen: () => ({ ok: true }) };
  const h = buildHandlers(stubRpcDeps({ oc: {}, topics: { live } }));
  assert.deepEqual((await rpc(h, "topics:thread", [{ sessionId: "ses_1" }])).body.result, { supported: true, sessionId: "ses_1" });
  assert.deepEqual((await rpc(h, "topics:seen", [{ sessionId: "ses_1", at: 1 }])).body.result, { ok: true });
});

test("a send naming a topic that isn't in the chat is refused BEFORE anything is posted, with the contract's sentence", async () => {
  const sent = [];
  const live = { validateSend: ({ topicId }) => { if (topicId === "top_bad") throw new TopicsError("That topic isn't in this chat any more"); } };
  const h = buildHandlers(stubRpcDeps({ oc: { sendPrompt: async (i) => { sent.push(i); return { ok: true }; } }, topics: { live } }));
  const bad = await rpc(h, "opencode:prompt", [{ sessionId: "ses_1", text: "hi", topicId: "top_bad" }]);
  assert.equal(bad.status, 400);
  assert.match(JSON.stringify(bad.body), /That topic isn't in this chat any more/);
  assert.deepEqual(sent, [], "nothing posted");
  const ok = await rpc(h, "opencode:prompt", [{ sessionId: "ses_1", text: "hi", topicId: "top_ok", messageID: "msg_1" }]);
  assert.equal(ok.status, 200);
  assert.equal(sent[0].topicId, "top_ok", "the topic travels with the send to the chokepoint");
  assert.equal(sent[0].origin, "user");
  await rpc(h, "opencode:prompt", [{ sessionId: "ses_1", text: "plain" }]);
  assert.equal(sent[1].topicId, undefined);
});
