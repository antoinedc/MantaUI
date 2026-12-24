import test from "node:test";
import assert from "node:assert/strict";
import { questionWithdrawResponse } from "./questionWithdrawRoute.mjs";

// the calling chat's transcript: one assistant message holding the running tool part
const transcript = (input, { status = "running" } = {}) => async (sid) =>
  sid === "ses_a" ? [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "tool", tool: "question_withdraw", callID: "call_1", state: { status, input } }] }] : [];
const ids = { sessionID: "ses_a", messageID: "msg_1", callID: "call_1" };
const spy = (result = { ok: true, question: { id: "sq_1" } }) => {
  const calls = [];
  return { calls, takeDown: async (...a) => (calls.push(["takeDown", ...a]), result), putBack: async (...a) => (calls.push(["putBack", ...a]), result) };
};

test("a verified call takes the card down for the calling session, and the reply says it is never an answer or approval", async () => {
  const questions = spy();
  const input = { id: "sq_1", reason: "answered_in_chat", note: "n" };
  const r = await questionWithdrawResponse({ ...ids, ...input }, { questions, listMessages: transcript(input) });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.match(r.body.message, /not an answer/i);
  assert.match(r.body.message, /approval/i);
  assert.match(r.body.message, /restore/i);
  assert.deepEqual(questions.calls, [["takeDown", "ses_a", "sq_1", { reason: "answered_in_chat", note: "n", replacedBy: undefined }]]);
});

test("restore: true puts the card back", async () => {
  const questions = spy();
  const input = { id: "sq_1", restore: true };
  const r = await questionWithdrawResponse({ ...ids, ...input }, { questions, listMessages: transcript(input) });
  assert.equal(r.body.ok, true);
  assert.deepEqual(questions.calls, [["putBack", "ses_a", "sq_1"]]);
});

test("the store's refusal and warning reach the model", async () => {
  const input = { id: "sq_1", reason: "done" };
  const refused = await questionWithdrawResponse({ ...ids, ...input }, { questions: spy({ ok: false, error: "That question isn't from this conversation" }), listMessages: transcript(input) });
  assert.deepEqual(refused, { status: 200, body: { ok: false, error: "That question isn't from this conversation" } });
  const warned = await questionWithdrawResponse({ ...ids, ...input }, { questions: spy({ ok: true, question: {}, warning: "its task couldn't be told: paused" }), listMessages: transcript(input) });
  assert.match(warned.body.message, /couldn't be told: paused/);
});

test("a caller that isn't the running call of that session changes nothing", async () => {
  const questions = spy();
  const input = { id: "sq_1", reason: "done" };
  for (const [body, listMessages] of [
    [{ sessionID: "ses_a", ...input }, transcript(input)],
    [{ ...ids, ...input }, transcript(input, { status: "completed" })],
    [{ ...ids, ...input }, transcript({ id: "sq_other", reason: "done" })],
    [{ ...ids, sessionID: "ses_other", ...input }, transcript(input)],
  ]) {
    const r = await questionWithdrawResponse(body, { questions, listMessages });
    assert.equal(r.status, 403, JSON.stringify(r));
  }
  assert.deepEqual(questions.calls, []);
});
