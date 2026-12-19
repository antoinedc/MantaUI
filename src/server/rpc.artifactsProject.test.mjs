// `artifacts:list` says which project the conversation belongs to (additive): the panel lists a project's sent files and hosted pages itself only when it belongs to none.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { dispatch, buildHandlers } from "./rpc.mjs";

const rig = (projectOfSession) => {
  const deps = stubRpcDeps({
    oc: { listMessages: async () => [], getSessionDirectory: async () => null },
    ...(projectOfSession ? { projectOfSession } : {}),
  });
  return buildHandlers(deps);
};

test("a conversation of a project: the answer carries its slug", async () => {
  const h = rig(async (sid) => (sid === "ses_a" ? "envie" : null));
  const r = await dispatch(h, "artifacts:list", [{ sessionId: "ses_a" }]);
  assert.equal(r.project, "envie");
  assert.equal(r.sessionId, "ses_a");
  assert.ok(Array.isArray(r.items) && r.counts);
});

test("a conversation of no project: project is null (not absent)", async () => {
  const h = rig(async () => null);
  const r = await dispatch(h, "artifacts:list", [{ sessionId: "ses_b" }]);
  assert.equal(r.project, null);
});

test("when the placement can't be read the answer stays what an older box sends (no project field)", async () => {
  const h = rig(async () => { throw new Error("registry unreadable"); });
  const r = await dispatch(h, "artifacts:list", [{ sessionId: "ses_c" }]);
  assert.equal("project" in r, false);
});

test("not wired: no project field, the existing answer is unchanged", async () => {
  const h = rig(null);
  const r = await dispatch(h, "artifacts:list", [{ sessionId: "ses_d" }]);
  assert.equal("project" in r, false);
  assert.ok(Array.isArray(r.items));
});
