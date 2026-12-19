// Who asked, and where the question belongs (spec 2026-12-15 FR-1): a chat Manta leads, an agent's own conversation, a subagent of either. The store and every read are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createChatQuestionCapture } from "./chatQuestionCapture.mjs";

const FORM = { id: "frm_1", sessionID: "ses_ask", metadata: { kind: "question" }, fields: [] };
function rig({ sessions = {}, homes = {}, projects = {}, captured = true } = {}) {
  const calls = [];
  const capture = createChatQuestionCapture({
    questions: { captureSession: async (form, ctx) => { calls.push({ form, ctx }); return { captured }; } },
    readSession: async (id) => (sessions[id] ? { state: "found", session: sessions[id] } : { state: "missing" }),
    homeOwnerOf: async (dir) => homes[dir] ?? null,
    projectOf: async (dir) => projects[dir] ?? null,
  });
  return { capture, calls };
}
// (the same reads, asked for a session without a form)
const ctxRig = (opts) => {
  const r = rig(opts);
  return r.capture.contextOf;
};

test("a question in a chat Manta leads is captured as the chat's, in its project, asked by Manta", async () => {
  const r = rig({ sessions: { ses_ask: { title: "Ronda chat", directory: "/p/ronda" } }, projects: { "/p/ronda": "ronda" }, homes: {} });
  assert.equal(await r.capture(FORM), true);
  assert.deepEqual(r.calls[0].ctx, { kind: "chat", parentSessionID: "ses_ask", title: "Ronda chat", agentName: "Manta", project: "ronda" });
});

test("a question in a chat that lives in Manta's own home (the lead's folder) is still a chat, never an agent's", async () => {
  const r = rig({ sessions: { ses_ask: { title: "t", directory: "/home/lead" } }, homes: { "/home/lead": { slug: "manta", name: "Manta", lead: true } } });
  await r.capture(FORM);
  assert.equal(r.calls[0].ctx.kind, "chat");
  assert.equal(r.calls[0].ctx.agentSlug, undefined);
});

test("a question in an agent's own conversation is that agent's, with its name", async () => {
  const r = rig({ sessions: { ses_ask: { title: "Dev chat", directory: "/home/dev-agent" } }, homes: { "/home/dev-agent": { slug: "dev", name: "Dev", lead: false } } });
  await r.capture(FORM);
  assert.deepEqual([r.calls[0].ctx.kind, r.calls[0].ctx.agentSlug, r.calls[0].ctx.agentName], ["agent-chat", "dev", "Dev"]);
});

test("a subagent's question belongs to the chat at the top (the card shows there); the subagent's own title and direct parent ride along", async () => {
  const r = rig({
    sessions: { ses_ask: { parentID: "ses_mid", title: "Check the roster", directory: "/p/x" }, ses_mid: { parentID: "ses_chat", title: "mid", directory: "/p/x" }, ses_chat: { title: "Chat", directory: "/p/x" } },
    projects: { "/p/x": "x" },
  });
  await r.capture(FORM);
  const { ctx } = r.calls[0];
  assert.deepEqual([ctx.kind, ctx.parentSessionID, ctx.project], ["subagent", "ses_chat", "x"]);
  assert.deepEqual(ctx.subagent, { title: "Check the roster", parentSessionID: "ses_mid" });
});

test("a session that can't be read is still captured as a chat of its own (the question is never lost for want of a read); a failed capture says so (the old path)", async () => {
  const a = rig({});
  assert.equal(await a.capture(FORM), true);
  assert.deepEqual([a.calls[0].ctx.kind, a.calls[0].ctx.parentSessionID, a.calls[0].ctx.project], ["chat", "ses_ask", null]);
  const b = rig({ captured: false });
  assert.equal(await b.capture(FORM), false);
});

test("a read that throws, or an owner lookup that fails, doesn't stop the capture", async () => {
  const capture = createChatQuestionCapture({
    questions: { captureSession: async () => ({ captured: true }) },
    readSession: async () => { throw new Error("opencode down"); },
    homeOwnerOf: async () => { throw new Error("x"); },
    projectOf: async () => { throw new Error("y"); },
  });
  assert.equal(await capture(FORM), true);
});

test("contextOf: the same answer a question in that session would get, for a box-written question about the session", async () => {
  const contextOf = ctxRig({ sessions: { ses_a: { title: "Dev chat", directory: "/home/dev-agent" } }, homes: { "/home/dev-agent": { slug: "dev", name: "Dev", lead: false } }, projects: { "/home/dev-agent": "ronda" } });
  assert.deepEqual(await contextOf("ses_a"), { kind: "agent-chat", parentSessionID: "ses_a", title: "Dev chat", agentSlug: "dev", agentName: "Dev", project: "ronda" });
});
