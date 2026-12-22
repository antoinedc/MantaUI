// Reviewer probe (#99 round 3 confirming review): the production wiring of the lead-chat fix, end to end over the REAL agents engine
// (agents.mjs list() + homeOwnerOf()), with agentModelOf and homeOwnerOf written exactly as index.mjs wires them. The repro
// (goPinChatLeadRepro.test.mjs) injects agentModelOf directly; this checks the lead's own roster row really carries its model setting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentsEngine } from "./agents.mjs";
import { fakeConfigWriter } from "./fixtures/agentConfigFake.mjs";
import { createConversationAsker } from "./goPinChat.mjs";
import { createChatQuestionCapture } from "./chatQuestionCapture.mjs";

const GO = "opencode-go/gpt-6-luna";
const NOW = Date.UTC(2026, 11, 18, 10, 5);

async function world(leadModelLine) {
  const base = await mkdtemp(join(tmpdir(), "gopin-lead-wiring-"));
  const root = join(base, "agents");
  const templatesDir = join(base, "templates");
  await mkdir(templatesDir, { recursive: true });
  await mkdir(join(root, "manta", "home"), { recursive: true });
  await writeFile(join(root, "manta", "agent.md"), `---\nname: Manta\ndescription: Leads.\nisolation: none\nrole: lead\n${leadModelLine}---\nLead prompt.\n`);
  const config = { cfg: { agent: {} }, edits: [], reloads: 0, failEdit: null, failReload: null };
  const engine = createAgentsEngine({ root, templatesDir, editConfig: fakeConfigWriter(config), reload: async () => ({ ok: true }), log: { warn() {} } });
  const capture = createChatQuestionCapture({
    questions: { captureSession: async () => ({ captured: true }) },
    readSession: async () => ({ state: "found", session: { directory: join(root, "manta", "home"), title: "Lead chat" } }),
    homeOwnerOf: (directory) => engine.homeOwnerOf(directory), // as index.mjs
    projectOf: async () => null,
  });
  const asked = [];
  const asker = createConversationAsker({
    ask: async (w) => (asked.push(w), { asked: true }),
    limitOfModel: () => ({ limited: true, provider: "opencode-go", resetsAt: Date.UTC(2026, 11, 21), window: "weekly" }),
    pickedModelOf: async () => null,
    agentModelOf: async (slug) => (await engine.list()).find((a) => a?.slug === slug)?.model ?? null, // as index.mjs
    contextOf: (sid) => capture.contextOf(sid),
    ownsSession: async () => false,
    now: () => NOW,
    log: { warn() {} },
  });
  return { engine, capture, asker, asked, cleanup: () => rm(base, { recursive: true, force: true }) };
}

const stop = { conversation: "ses_lead", provider: "opencode-go", model: "gpt-6-luna", window: "weekly", stoppedAt: NOW };

test("real wiring: the lead's own row from list() carries its model setting, and a lead chat on it is asked", async () => {
  const w = await world(`model: ${GO}\n`);
  try {
    const lead = (await w.engine.list()).find((a) => a.slug === "manta");
    assert.equal(lead.role, "lead");
    assert.equal(lead.error, undefined);
    assert.equal(lead.model, GO);
    const ctx = await w.capture.contextOf("ses_lead");
    assert.equal(ctx.kind, "chat");
    assert.equal(ctx.leadSlug, "manta");
    const out = await w.asker.onStopped(stop);
    assert.equal(out.asked, true, `not asked: ${out.why}`);
  } finally {
    await w.cleanup();
  }
});

test("real wiring: a lead with no model setting (Auto) is not asked", async () => {
  const w = await world("");
  try {
    const out = await w.asker.onStopped(stop);
    assert.equal(out.asked, false);
  } finally {
    await w.cleanup();
  }
});
