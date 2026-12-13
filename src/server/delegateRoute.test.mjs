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
});

test("anything else is not a job path", () => {
  for (const p of ["/api/delegate", "/api/delegate/approvals", "/api/delegate/ab12cd3/stop", "/api/delegate/AB12CD34/stop", "/api/delegate/job_f16bb57d/stop", `/api/delegate/${TRACKED}/stop/x`, `/api/delegate/${TRACKED}/delete`, "/api/delegate/../x", undefined]) {
    assert.equal(matchDelegateJobPath(p), null, String(p));
  }
});

test("stop needs the caller's session; the engine decides the rest and its refusals pass through", async () => {
  const asked = [];
  const engine = { stopOwnedJob: async (id, input) => (asked.push([id, input]), asked.length === 1 ? { ok: true } : { ok: false, status: 403, error: "that job belongs to another session" }) };
  assert.deepEqual(await delegateStopResponse(engine, "ab12cd34", {}), { status: 400, body: { ok: false, error: "sessionID is required: only the session that started a job can stop it" } });
  assert.deepEqual(asked, [], "no session, no engine call: nothing is stopped");
  assert.deepEqual(await delegateStopResponse(engine, TRACKED, { sessionID: "ses_a" }), { status: 200, body: { ok: true } });
  assert.deepEqual(await delegateStopResponse(engine, TRACKED, { sessionID: "ses_b" }), { status: 403, body: { ok: false, error: "that job belongs to another session" } });
  assert.deepEqual(asked, [[TRACKED, { sessionID: "ses_a" }], [TRACKED, { sessionID: "ses_b" }]]);
});
