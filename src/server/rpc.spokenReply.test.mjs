// Voice mode §6 at the RPC seam: a client never sends `via: "voice-call"`, and a spoken, unconfirmed reply to a chat's own question or permission
// is refused before opencode is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { buildHandlers, dispatch } from "./rpc.mjs";
import { createLegacyQuestions } from "./legacyQuestions.mjs";

function rig() {
  const calls = [];
  const oc = {
    replyQuestion: async (i) => calls.push(["replyQuestion", i.requestId]),
    replyPermission: async (i) => calls.push(["replyPermission", i.requestId]),
  };
  const agents = {
    questionAnswer: async (i) => (calls.push(["questionAnswer", i.via]), { ok: true }),
    itemWaitAnswer: async (i) => (calls.push(["itemWaitAnswer", i.via]), { ok: true }),
  };
  return { handlers: buildHandlers(stubRpcDeps({ oc, agents })), calls };
}

const REPLIES = {
  "opencode:question-reply": { requestId: "frm_1", answers: [["a"]], sessionId: "ses_1" },
  "opencode:permission-reply": { requestId: "per_1", reply: "once", sessionId: "ses_1" },
};
const ALL = { ...REPLIES, "agents:question-answer": { id: "sq_1", answers: [["a"]] }, "agents:item-wait-answer": { waitId: "itm_1", holdSeq: 1, choice: "a" } };

for (const [channel, input] of Object.entries(ALL)) {
  test(`${channel}: a client sending voice-call is refused, confirmed or not`, async () => {
    const { handlers, calls } = rig();
    for (const confirmed of [undefined, true]) {
      await assert.rejects(dispatch(handlers, channel, [{ ...input, via: "voice-call", confirmed }]), (e) => e.rpcStatus === 400 && /\S/.test(e.message));
    }
    assert.deepEqual(calls, []);
  });
}

for (const [channel, input] of Object.entries(REPLIES)) {
  test(`${channel}: spoken and unconfirmed is CONFIRM_REQUIRED before opencode; confirmed, or with no via, it goes as before`, async () => {
    const { handlers, calls } = rig();
    for (const via of ["voice", "something-spoken"]) {
      const out = await dispatch(handlers, channel, [{ ...input, via }]);
      assert.deepEqual([out.ok, out.code, typeof out.error], [false, "CONFIRM_REQUIRED", "string"]);
    }
    assert.deepEqual(calls, []);
    await dispatch(handlers, channel, [{ ...input, via: "voice", confirmed: true }]);
    await dispatch(handlers, channel, [{ ...input, requestId: `${input.requestId}_tapped` }]);
    assert.equal(calls.length, 2);
  });
}

test("an older app's reply to a stored card can't carry a spoken answer past the lock", async () => {
  const { handlers, calls } = rig();
  const answered = [];
  const legacy = createLegacyQuestions({
    questions: { listFacts: async () => ({ boxIds: new Set() }), answer: async (id) => (answered.push(id), { ok: true }) },
    bus: {},
  });
  const reply = (input) => dispatch(legacy.handlersFor(handlers, "opencode:question-reply", ""), "opencode:question-reply", [{ requestId: "sq_1", answers: [["a"]], ...input }]);
  assert.equal((await reply({ via: "voice" })).code, "CONFIRM_REQUIRED");
  await assert.rejects(reply({ via: "voice-call" }), (e) => e.rpcStatus === 400);
  assert.deepEqual([answered, calls], [[], []]);
  await reply({});
  assert.deepEqual(answered, ["sq_1"]);
});
