// Reviewer repro (round 3 of #99): a conversation in the LEAD's own home, running on the lead's model setting (a Go model, no per-conversation
// pick), stopped on Go's weekly limit. Spec US-5 names "a lead chat"; FR-001 counts "the agent's model setting" as hand-picked.
// Expected by the spec: asked. This test asserts the spec and FAILS on b12852990.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createConversationAsker } from "./goPinChat.mjs";
import { createChatQuestionCapture } from "./chatQuestionCapture.mjs";

const GO = "opencode-go/gpt-6-luna";
const MON = Date.UTC(2026, 11, 21);
const NOW = Date.UTC(2026, 11, 18, 10, 5);

test("a lead chat on the lead's own pinned Go model (no pick of its own) is asked (US-5 'a lead chat', FR-001)", async () => {
  const capture = createChatQuestionCapture({
    questions: { captureSession: async () => ({ captured: true }) },
    readSession: async () => ({ state: "found", session: { directory: "/home/u/.manta/agents/manta/home", title: "Lead chat" } }),
    homeOwnerOf: async () => ({ slug: "manta", name: "Manta", lead: true }),
    projectOf: async () => null,
  });
  const ctx = await capture.contextOf("ses_lead");
  const asked = [];
  const asker = createConversationAsker({
    ask: async (w) => (asked.push(w), { asked: true }),
    limitOfModel: () => ({ limited: true, provider: "opencode-go", resetsAt: MON, window: "weekly" }),
    pickedModelOf: async () => null,
    agentModelOf: async (slug) => (slug === "manta" ? GO : null), // the lead's model setting is the Go model
    contextOf: async () => ctx,
    ownsSession: async () => false,
    now: () => NOW,
    log: { warn() {} },
  });
  const out = await asker.onStopped({ conversation: "ses_lead", provider: "opencode-go", model: "gpt-6-luna", window: "weekly", stoppedAt: NOW });
  assert.deepEqual({ kind: ctx.kind, agentSlug: ctx.agentSlug ?? null }, { kind: "chat", agentSlug: null }); // the lead's slug is dropped here
  assert.equal(out.asked, true, `not asked: ${out.why}`);
});
