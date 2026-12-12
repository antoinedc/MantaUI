import { test } from "node:test";
import assert from "node:assert/strict";
import { EMPTY_CHAT_GRACE_MS, isAgentHomeDir, isHiddenEmptyChat, isRootRole, sessionRole } from "./sessionRail.mjs";

const where = { roots: ["/home/u/.manta/agents", "/mnt/real/agents", "/home/u/.manta/agents-removed-20261128"], leads: ["manta"] };

test("isAgentHomeDir: <root>/<slug>/home of any agent that is not the lead, whether or not the agent still exists", () => {
  assert.equal(isAgentHomeDir("/home/u/.manta/agents/dev/home", where), true);
  assert.equal(isAgentHomeDir("/home/u/.manta/agents/dev/home/", where), true, "a trailing slash");
  assert.equal(isAgentHomeDir("/mnt/real/agents/tech-lead/home", where), true, "the spelling the disk resolves to");
  assert.equal(isAgentHomeDir("/home/u/.manta/agents-removed-20261128/seo/home", where), true, "a retired agent's folder");
  assert.equal(isAgentHomeDir("/home/u/.manta/agents/never-existed/home", where), true, "decided by the path");
});

test("isAgentHomeDir: the lead's home, a subfolder of a home, a project folder, a task worktree and empty input are not", () => {
  assert.equal(isAgentHomeDir("/home/u/.manta/agents/manta/home", where), false, "Manta's conversations are chats");
  assert.equal(isAgentHomeDir("/home/u/.manta/agents/dev/home/sub", where), false);
  assert.equal(isAgentHomeDir("/home/u/.manta/agents/dev", where), false);
  assert.equal(isAgentHomeDir("/home/u/.manta/agents/dev/homework", where), false);
  assert.equal(isAgentHomeDir("/home/u/projects/envie", where), false);
  assert.equal(isAgentHomeDir("/home/u/.manta/agents-other/dev/home", where), false);
  assert.equal(isAgentHomeDir("", where), false);
  assert.equal(isAgentHomeDir(null, where), false);
  assert.equal(isAgentHomeDir("/home/u/.manta/agents/dev/home", { roots: [] }), false);
  assert.equal(isAgentHomeDir("/home/u/.manta/agents/dev/home", null), false);
});

test("topicSource: a chat the migration turned into a project's topic history, below an agent conversation and above a plain chat; never a root", () => {
  assert.equal(sessionRole({ sessionId: "s", topicSource: true }), "topicSource");
  assert.equal(sessionRole({ sessionId: "s", topicSource: true, agentHome: true }), "agentConversation");
  assert.equal(sessionRole({ sessionId: "s", topicSource: true, routineRun: true }), "routineRun");
  assert.equal(sessionRole({ sessionId: "s", topicSource: true, jobRecord: true }), "job");
  assert.equal(sessionRole({ sessionId: null, topicSource: true }), "terminal");
  assert.equal(isRootRole("topicSource"), false, "phase-1 code gives it no row of its own (the open one keeps its row)");
});

test("isRootRole / isHiddenEmptyChat: chats and terminals (and a node of an older box) are roots; an old empty chat is hidden unless it is open", () => {
  for (const r of ["chat", "terminal", undefined, null]) assert.equal(isRootRole(r), true);
  for (const r of ["job", "subagent", "routineRun", "agentConversation"]) assert.equal(isRootRole(r), false);
  const now = 10 * 3_600_000;
  const empty = (createdAt) => ({ role: "chat", empty: true, createdAt });
  assert.equal(isHiddenEmptyChat(empty(now - EMPTY_CHAT_GRACE_MS + 1), now, false), false, "a new chat always shows");
  assert.equal(isHiddenEmptyChat(empty(now - EMPTY_CHAT_GRACE_MS - 1), now, false), true);
  assert.equal(isHiddenEmptyChat(empty(now - EMPTY_CHAT_GRACE_MS - 1), now, true), false, "the open one stays");
  assert.equal(isHiddenEmptyChat({ role: "chat", empty: true }, now, false), false, "unknown age keeps the row");
  assert.equal(isHiddenEmptyChat({ role: "chat", createdAt: 0 }, now, false), false, "not empty");
  assert.equal(isHiddenEmptyChat({ role: "job", empty: true, createdAt: 0 }, now, false), false, "only chats");
});

test("sessionRole is exported from the shared module", () => {
  assert.equal(sessionRole({ sessionId: "s", agentHome: true }), "agentConversation");
});
