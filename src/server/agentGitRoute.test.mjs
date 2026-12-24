import test from "node:test";
import assert from "node:assert/strict";
import { agentGitResponse, matchAgentGitPath } from "./agentGitRoute.mjs";

test("the agent git paths match, nothing else does", () => {
  assert.deepEqual(matchAgentGitPath("/api/agent/publish"), { action: "publish" });
  assert.deepEqual(matchAgentGitPath("/api/agent/fetch"), { action: "fetch" });
  assert.deepEqual(matchAgentGitPath("/api/agent/merge"), { action: "merge" });
  assert.deepEqual(matchAgentGitPath("/api/agent/merge-command"), { action: "merge-command" });
  for (const p of ["/api/agent", "/api/agents/publish", "/api/agent/publish/x", "/api/agent/merges", "/api/agent/../publish", undefined]) assert.equal(matchAgentGitPath(p), null, String(p));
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
  // a field the tool doesn't have is dropped, never handed on
  const ok = await agentGitResponse("fetch", { ...ids, remote: "elsewhere" }, { publisher, listMessages: transcript({ tool: "git_fetch", input: {} }) });
  assert.deepEqual(ok, { status: 200, body: { ok: true, copyPath: "/c", updated: [] } });
  assert.deepEqual(publisher.calls, [["fetch", { sessionID: "ses_a" }]]);
});

test("fetch: a named branch is part of the verified input", async () => {
  const publisher = publisherSpy();
  const listMessages = transcript({ tool: "git_fetch", input: { branch: "task/other" } });
  const r = await agentGitResponse("fetch", { ...ids, branch: "task/other" }, { publisher, listMessages });
  assert.equal(r.status, 200);
  assert.deepEqual(publisher.calls, [["fetch", { sessionID: "ses_a", branch: "task/other" }]]);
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
  assert.equal((await agentGitResponse("delete", ids, { publisher: publisherSpy(), listMessages: async () => [] })).status, 404);
});

test("merge: a verified git_merge call reaches the merger with exactly what the tool was given; an unverified one merges nothing", async () => {
  const calls = [];
  const merger = { request: async (a) => (calls.push(a), { ok: true, status: "merged", message: "m" }) };
  const input = { number: 7, commit: "abc1234", whenChecksPass: true, project: "p-1" };
  const r = await agentGitResponse("merge", { ...ids, ...input, repository: "acme/other" }, { merger, listMessages: transcript({ tool: "git_merge", input }) });
  assert.deepEqual(r, { status: 200, body: { ok: true, status: "merged", message: "m" } });
  assert.deepEqual(calls, [{ sessionID: "ses_a", ...input }]);
  const no = await agentGitResponse("merge", { ...ids, ...input, number: 8 }, { merger, listMessages: transcript({ tool: "git_merge", input }) });
  assert.equal(no.status, 403);
  assert.equal(calls.length, 1);
});

test("merge-command: the plugin asks what a shell command is refused with; only the session and the command reach the merger", async () => {
  const merger = { commandRefusal: async (sid, command) => (command === "gh pr merge 1" ? `no, ${sid}` : null) };
  assert.deepEqual(await agentGitResponse("merge-command", { sessionID: "ses_a", command: "gh pr merge 1" }, { merger }), { status: 200, body: { refuse: "no, ses_a" } });
  assert.deepEqual(await agentGitResponse("merge-command", { sessionID: "ses_a", command: "ls" }, { merger }), { status: 200, body: { refuse: null } });
  assert.equal((await agentGitResponse("merge-command", { command: "ls" }, { merger })).status, 400);
});
