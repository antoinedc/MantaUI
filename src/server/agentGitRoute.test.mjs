import test from "node:test";
import assert from "node:assert/strict";
import { agentGitResponse, matchAgentGitPath } from "./agentGitRoute.mjs";

test("the two agent git paths match, nothing else does", () => {
  assert.deepEqual(matchAgentGitPath("/api/agent/publish"), { action: "publish" });
  assert.deepEqual(matchAgentGitPath("/api/agent/fetch"), { action: "fetch" });
  for (const p of ["/api/agent", "/api/agents/publish", "/api/agent/publish/x", "/api/agent/merge", "/api/agent/../publish", undefined]) assert.equal(matchAgentGitPath(p), null, String(p));
});

// the calling chat's transcript: one assistant message holding the running tool part
const transcript = ({ tool, input, status = "running", sessionID = "ses_a" }) => async (sid) =>
  sid === sessionID ? [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "tool", tool, callID: "call_1", state: { status, input } }] }] : [];
const publisherSpy = () => {
  const calls = [];
  return { calls, publish: async (a) => (calls.push(["publish", a]), { ok: true, branch: "b" }), fetch: async (a) => (calls.push(["fetch", a]), { ok: true, copyPath: "/c", updated: [] }) };
};
const ids = { sessionID: "ses_a", messageID: "msg_1", callID: "call_1" };

test("publish: a verified call reaches the publisher with the session and the title and body the agent gave", async () => {
  const publisher = publisherSpy();
  const listMessages = transcript({ tool: "git_publish", input: { title: "T", body: "B" } });
  const r = await agentGitResponse("publish", { ...ids, title: "T", body: "B" }, { publisher, listMessages });
  assert.deepEqual(r, { status: 200, body: { ok: true, branch: "b" } });
  assert.deepEqual(publisher.calls, [["publish", { sessionID: "ses_a", title: "T", body: "B" }]]);
});

test("fetch: a verified call reaches the publisher with the session only", async () => {
  const publisher = publisherSpy();
  // a field the tool doesn't have (a `branch`) is dropped, never handed on
  const ok = await agentGitResponse("fetch", { ...ids, branch: "main" }, { publisher, listMessages: transcript({ tool: "git_fetch", input: {} }) });
  assert.deepEqual(ok, { status: 200, body: { ok: true, copyPath: "/c", updated: [] } });
  assert.deepEqual(publisher.calls, [["fetch", { sessionID: "ses_a" }]]);
});

test("a caller that isn't the running call of that session pushes nothing: no tool call, another tool, a finished call, another input", async () => {
  const publisher = publisherSpy();
  const refuse = async (body, listMessages) => {
    const r = await agentGitResponse("publish", body, { publisher, listMessages });
    assert.equal(r.status, 403, JSON.stringify(r));
    assert.equal(r.body.ok, false);
  };
  await refuse({ sessionID: "ses_a" }, transcript({ tool: "git_publish", input: {} })); // the box token alone: no message or call id
  await refuse(ids, transcript({ tool: "git_fetch", input: {} })); // another tool's call
  await refuse(ids, transcript({ tool: "git_publish", input: {}, status: "completed" })); // already finished
  await refuse(ids, transcript({ tool: "git_publish", input: { title: "other" } })); // not this input
  await refuse({ ...ids, sessionID: "ses_other" }, transcript({ tool: "git_publish", input: {} })); // a session whose transcript has no such call
  assert.deepEqual(publisher.calls, []);
});

test("a missing session id is a 400, and a transcript that can't be read is a 503 that says nothing was pushed", async () => {
  const publisher = publisherSpy();
  assert.deepEqual(await agentGitResponse("publish", {}, { publisher, listMessages: transcript({ tool: "git_publish", input: {} }) }), { status: 400, body: { ok: false, error: "sessionID is required" } });
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const r = await agentGitResponse("publish", ids, { publisher, listMessages: async () => { throw new Error("db busy"); } });
    assert.equal(r.status, 503);
    assert.match(r.body.error, /nothing was pushed/);
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(publisher.calls, []);
});

test("an unknown action is a 404", async () => {
  assert.equal((await agentGitResponse("merge", ids, { publisher: publisherSpy(), listMessages: async () => [] })).status, 404);
});
