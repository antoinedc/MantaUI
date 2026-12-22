import { test } from "node:test";
import assert from "node:assert/strict";
import { effectiveCacheTtl, explicitCacheTtl, isConversationSession, isPauseGap, sessionHasPaused } from "./cacheTtlPolicy.mjs";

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

const MIN = 60_000;

test("isPauseGap: more than 5 minutes between two request starts is a pause; exactly 5, no previous start or garbage is not", () => {
  assert.equal(isPauseGap(0, 5 * MIN + 1), true);
  assert.equal(isPauseGap(0, 5 * MIN), false);
  assert.equal(isPauseGap(0, MIN), false);
  assert.equal(isPauseGap(null, 10 * MIN), false);
  assert.equal(isPauseGap(undefined, 10 * MIN), false);
  assert.equal(isPauseGap(10 * MIN, 0), false, "a clock that went backwards is not a pause");
  assert.equal(isPauseGap(0, Number.NaN), false);
});

const step = (created, role = "assistant") => ({ info: { role, time: { created } } });

test("sessionHasPaused: any gap over 5 minutes between consecutive assistant message creation times", () => {
  assert.equal(sessionHasPaused([step(0), step(2 * MIN), step(4 * MIN)]), false);
  assert.equal(sessionHasPaused([step(0), step(2 * MIN), step(12 * MIN), step(13 * MIN)]), true);
});

test("sessionHasPaused: user messages do not count as request starts; order does not matter; missing times are skipped", () => {
  assert.equal(sessionHasPaused([step(0), step(MIN, "user"), step(2 * MIN)]), false);
  assert.equal(sessionHasPaused([step(0), step(30 * MIN, "user"), step(2 * MIN)]), false, "only assistant steps are model requests");
  assert.equal(sessionHasPaused([step(12 * MIN), step(0)]), true);
  assert.equal(sessionHasPaused([step(0), { info: { role: "assistant" } }, { info: { role: "assistant", time: {} } }, step(MIN)]), false);
});

test("sessionHasPaused: nothing or garbage is false", () => {
  assert.equal(sessionHasPaused([]), false);
  assert.equal(sessionHasPaused(null), false);
  assert.equal(sessionHasPaused(undefined), false);
  assert.equal(sessionHasPaused([step(0)]), false);
});

test("effectiveCacheTtl: never chosen, not a conversation, has paused → 1h (the plugin's switch); a choice still wins", () => {
  assert.equal(effectiveCacheTtl({ chosen: null, conversation: false, paused: true }), "1h");
  assert.equal(effectiveCacheTtl({ chosen: null, conversation: false, paused: false }), "5m");
  assert.equal(effectiveCacheTtl({ chosen: "5m", conversation: false, paused: true }), "5m");
  assert.equal(effectiveCacheTtl({ chosen: "1h", conversation: false, paused: false }), "1h");
  assert.equal(effectiveCacheTtl({ chosen: null, conversation: true, paused: false }), "1h");
});

test("effectiveCacheTtl: a session whose kind is not known yet stays 5m even when it paused (the plugin leaves such a request alone)", () => {
  assert.equal(effectiveCacheTtl({ chosen: null, conversation: null, paused: true }), "5m");
});
