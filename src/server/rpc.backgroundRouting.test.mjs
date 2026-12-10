// `background:live-cards` (phase 4a): reaches the routing engine with the session id; an unwired box answers `{supported:false}`, never an error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stubRpcDeps } from "./fixtures/rpcStubDeps.mjs";
import { dispatch, buildHandlers } from "./rpc.mjs";

const rig = (backgroundRouting) =>
  buildHandlers(
    stubRpcDeps({
      local: { configGet: async () => ({ projects: [] }) },
      oc: {},
      syncState: { applyConfig() {}, refreshNow: async () => {}, snapshot: () => ({ projects: [] }), everSucceeded: () => true },
      ...(backgroundRouting ? { backgroundRouting } : {}),
    }),
  );

test("background:live-cards passes the session id to the engine and returns its answer as is", async () => {
  const seen = [];
  const handlers = rig({
    liveCards: async (a) => {
      seen.push(a);
      return { supported: true, revision: 3, cards: [{ id: "lc_1" }] };
    },
  });
  assert.deepEqual(await dispatch(handlers, "background:live-cards", [{ sessionId: "ses_a" }]), { supported: true, revision: 3, cards: [{ id: "lc_1" }] });
  assert.deepEqual(seen, [{ sessionId: "ses_a" }]);
});

test("a box without the routing answers supported:false (the client draws the phase-1 chat), not an error", async () => {
  assert.deepEqual(await dispatch(rig(null), "background:live-cards", [{ sessionId: "ses_a" }]), { supported: false });
});
