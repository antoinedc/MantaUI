import test from "node:test";
import assert from "node:assert/strict";
import { delegateStopResponse, matchDelegateJobPath } from "./delegateRoute.mjs";

const TRACKED = "job_f16bb57d-1c2e-4a7b-9d3f-0a1b2c3d4e5f";

test("a job path takes an 8-hex id and a request-tracked job_<uuid> id, with or without an action", () => {
  assert.deepEqual(matchDelegateJobPath("/api/delegate/ab12cd34/stop"), { id: "ab12cd34", action: "stop" });
  assert.deepEqual(matchDelegateJobPath(`/api/delegate/${TRACKED}/stop`), { id: TRACKED, action: "stop" });
  assert.deepEqual(matchDelegateJobPath(`/api/delegate/${TRACKED}/extend`), { id: TRACKED, action: "extend" });
  assert.deepEqual(matchDelegateJobPath(`/api/delegate/${TRACKED}/send`), { id: TRACKED, action: "send" });
  assert.deepEqual(matchDelegateJobPath(`/api/delegate/${TRACKED}`), { id: TRACKED, action: undefined });
  const routineRun = `job_${"0123456789abcdef".repeat(2)}`; // as routines.mjs mints it
  for (const action of ["stop", "extend", "send"]) assert.deepEqual(matchDelegateJobPath(`/api/delegate/${routineRun}/${action}`), { id: routineRun, action });
});

test("anything else is not a job path", () => {
  for (const p of ["/api/delegate", "/api/delegate/approvals", "/api/delegate/ab12cd3/stop", "/api/delegate/AB12CD34/stop", "/api/delegate/job_f16bb57d/stop", `/api/delegate/${TRACKED}/stop/x`, `/api/delegate/${TRACKED}/delete`, "/api/delegate/../x", undefined]) {
    assert.equal(matchDelegateJobPath(p), null, String(p));
  }
});

// The calling chat's transcript as the box reads it: one assistant message holding the running delegate_stop tool part.
const callOf = ({ sessionID = "ses_a", messageID = "msg_1", callID = "call_1", id = TRACKED, status = "running", tool = "delegate_stop", input } = {}) => ({
  sessionID,
  listMessages: async (sid) => (sid === sessionID ? [{ info: { id: messageID, role: "assistant" }, parts: [{ type: "tool", tool, callID, state: { status, input: input ?? { id } } }] }] : []),
});

test("stop needs the caller's session; the engine decides ownership and its refusals pass through", async () => {
  const asked = [];
  const engine = { stopOwnedJob: async (id, input) => (asked.push([id, input]), asked.length === 1 ? { ok: true } : { ok: false, status: 403, error: "that job belongs to another session" }) };
  const c = callOf();
  const deps = { listMessages: c.listMessages };
  const call = { messageID: "msg_1", callID: "call_1" };
  assert.deepEqual(await delegateStopResponse(engine, "ab12cd34", {}, deps), { status: 400, body: { ok: false, error: "sessionID is required: only the session that started a job can stop it" } });
  assert.deepEqual(asked, [], "no session, no engine call: nothing is stopped");
  assert.deepEqual(await delegateStopResponse(engine, TRACKED, { sessionID: "ses_a", ...call }, deps), { status: 200, body: { ok: true } });
  assert.deepEqual(await delegateStopResponse(engine, TRACKED, { sessionID: "ses_a", ...call }, deps), { status: 403, body: { ok: false, error: "that job belongs to another session" } });
  assert.deepEqual(asked, [[TRACKED, { sessionID: "ses_a" }], [TRACKED, { sessionID: "ses_a" }]]);
});

test("a forged or unverifiable caller can't stop anything: the engine is never asked", async () => {
  const asked = [];
  const engine = { stopOwnedJob: async (...a) => (asked.push(a), { ok: true }) };
  const live = callOf({ sessionID: "ses_owner" });
  const refused = async (body, deps = { listMessages: live.listMessages }, id = TRACKED) => {
    const r = await delegateStopResponse(engine, id, body, deps);
    assert.equal(r.status, 403, JSON.stringify(r));
    assert.equal(r.body.ok, false);
    return r;
  };
  // the box token alone: a body naming the owner's session but no calling tool
  await refused({ sessionID: "ses_owner" });
  // the owner's session id with a call id that is not running in it
  await refused({ sessionID: "ses_owner", messageID: "msg_1", callID: "call_other" });
  await refused({ sessionID: "ses_owner", messageID: "msg_other", callID: "call_1" });
  // a real running call of ANOTHER chat, presented under the owner's session id
  const other = callOf({ sessionID: "ses_other" });
  await refused({ sessionID: "ses_owner", messageID: "msg_1", callID: "call_1" }, { listMessages: other.listMessages });
  // the owner's own running call, but for a different job id than the one being stopped
  await refused({ sessionID: "ses_owner", messageID: "msg_1", callID: "call_1" }, undefined, "ab12cd34");
  // a call that is no longer running, or is a different tool
  for (const c of [callOf({ sessionID: "ses_owner", status: "completed" }), callOf({ sessionID: "ses_owner", tool: "delegate_extend" })]) {
    await refused({ sessionID: "ses_owner", messageID: "msg_1", callID: "call_1" }, { listMessages: c.listMessages });
  }
  assert.deepEqual(asked, [], "none of them reached the engine");
  // and the real thing from the owner is accepted
  assert.equal((await delegateStopResponse(engine, TRACKED, { sessionID: "ses_owner", messageID: "msg_1", callID: "call_1" }, { listMessages: live.listMessages })).status, 200);
  assert.equal(asked.length, 1);
});

test("a transcript that can't be read is a refusal that says so, never a stop", async () => {
  const asked = [];
  const engine = { stopOwnedJob: async (...a) => (asked.push(a), { ok: true }) };
  const r = await delegateStopResponse(engine, TRACKED, { sessionID: "ses_a", messageID: "m", callID: "c" }, { listMessages: async () => { throw new Error("opencode is down"); } });
  assert.equal(r.status, 503);
  assert.match(r.body.error, /couldn't verify/i);
  assert.deepEqual(asked, []);
});
