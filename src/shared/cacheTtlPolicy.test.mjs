import { test } from "node:test";
import assert from "node:assert/strict";
import { effectiveCacheTtl, explicitCacheTtl, isConversationSession } from "./cacheTtlPolicy.mjs";

test("explicitCacheTtl: only a stored 5m / 1h is a choice; absent, null or garbage is 'never chosen'", () => {
  assert.equal(explicitCacheTtl({ cacheTtl: "5m" }), "5m");
  assert.equal(explicitCacheTtl({ cacheTtl: "1h" }), "1h");
  for (const c of [{}, { cacheTtl: null }, { cacheTtl: "2h" }, null, undefined]) assert.equal(explicitCacheTtl(c), null);
});

test("isConversationSession: a root, non-internal session is a conversation", () => {
  assert.equal(isConversationSession({ id: "s", parentID: null }), true);
  assert.equal(isConversationSession({ id: "s" }), true);
  assert.equal(isConversationSession({ id: "s", metadata: { manta: { agentChat: true } } }), true);
});

test("isConversationSession: a child, an internal-marked session, a housekeeping agent and garbage are not", () => {
  assert.equal(isConversationSession({ id: "c", parentID: "p" }), false);
  assert.equal(isConversationSession({ id: "r", metadata: { manta: { internal: true, routineId: "x" } } }), false);
  assert.equal(isConversationSession({ id: "t", agent: "title" }), false);
  assert.equal(isConversationSession(null), false);
  assert.equal(isConversationSession("x"), false);
});

test("effectiveCacheTtl: an explicit choice wins everywhere", () => {
  assert.equal(effectiveCacheTtl({ chosen: "5m", conversation: true }), "5m");
  assert.equal(effectiveCacheTtl({ chosen: "1h", conversation: false }), "1h");
});

test("effectiveCacheTtl: never chosen → 1h for a conversation, 5m for everything else (and while not known yet)", () => {
  assert.equal(effectiveCacheTtl({ chosen: null, conversation: true }), "1h");
  assert.equal(effectiveCacheTtl({ chosen: null, conversation: false }), "5m");
  assert.equal(effectiveCacheTtl({ chosen: null, conversation: null }), "5m");
  assert.equal(effectiveCacheTtl(), "5m");
});
