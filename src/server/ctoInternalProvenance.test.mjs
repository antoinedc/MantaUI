// ctoInternalProvenance.test.mjs — how the CTO pipeline (engine ingest, tool scan, plan runner) consumes the
// internal-sessions provenance of internalSessions.mjs. Removed with the CTO.
import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createInternalSessions, internalSessionsStore } from "./internalSessions.mjs";
import { createCtoEngine } from "./ctoEngine.mjs";
import { collectDbRows } from "./ctoToolScan.mjs";
import { createCtoPlanRunner } from "./ctoAct.mjs";
import { withConversationRole } from "./ctoBinding.mjs";

test("an internal session's late events never reach the CTO engine's presence or segmentation, despite a user tmux match", async () => {
  const first = createInternalSessions();
  await first.beginInternalSession()("restart-internal");
  const restarted = createInternalSessions();
  const projects = async () => [{ tmuxSession: "work", windows: [{ opencodeSessionId: "restart-internal", owner: "user" }] }];
  let observations = 0;
  const engine = createCtoEngine({
    configGet: async () => ({ ctoEnabled: false }),
    getSessionInfo: (sid) => restarted.resolvePipelineSession(sid, projects),
    segmenterOverride: { observe: () => { observations++; } },
    now: () => 123456,
  });
  const before = engine.getPresence();
  engine.observeEvent({ type: "user.message.created", properties: { sessionID: "restart-internal", message: { role: "user", text: "internal" } } });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(engine.getPresence(), before);
  assert.equal(observations, 0);
});

test("corrupt provenance makes the CTO tool scan fail closed too", async () => {
  const prior = await internalSessionsStore.load();
  try {
    await writeFile(internalSessionsStore.path, "not-json", { mode: 0o600 });
    await assert.rejects(collectDbRows({ prepare: () => ({ all: () => [] }) }, { sinceTs: 0, untilTs: 10 }));
  } finally { await internalSessionsStore.save(prior); }
});

test("headless plan execution also persists ownership before its first prompt", async () => {
  let sent = false;
  const run = createCtoPlanRunner({
    resolveParent: async () => ({ parentDirectory: "/work", parentSessionID: "parent" }),
    createSession: async () => ({ ok: true, id: "plan-headless" }),
    listMessages: async () => [],
    deleteSession: async () => {},
    sendPrompt: async () => {
      assert.equal(await createInternalSessions().isInternalSession("plan-headless"), true);
      sent = true;
      return { ok: false };
    },
  });
  await run({ plan: { id: "p", steps: ["inspect"], verify: { kind: "session-ok" } } });
  assert.equal(sent, true);
});

for (const cleanupFails of [false, true]) {
  test(`headless plan provenance failure stops prompting, cleanup failure=${cleanupFails}`, async () => {
    let deleted = false;
    const run = createCtoPlanRunner({
      trackCreation: () => async () => { throw new Error("disk-full"); },
      resolveParent: async () => ({ parentDirectory: "/work" }),
      createSession: async () => ({ ok: true, id: "failed-plan" }),
      sendPrompt: async () => assert.fail("provenance must persist before prompting"),
      deleteSession: async () => { deleted = true; if (cleanupFails) throw new Error("delete-failed"); },
    });
    const result = await run({ plan: { id: "p", steps: ["inspect"], verify: { kind: "session-ok" } } });
    assert.equal(result.reason, "provenance-error");
    assert.equal(result.cleanupCode, cleanupFails ? "cleanup-error" : undefined);
    assert.equal(deleted, true);
  });
}

// P3a1 review blocker 4 — the durable CEO conversation carries DISTINCT role provenance (from the binding
// record, never the generic tombstones): withConversationRole puts it in front of the generic classification.
test("the conversation binding resolves as a DISTINCT role: cto_conversation wins over tmux; tombstones are cto_internal", async () => {
  const is = createInternalSessions();
  await is.beginInternalSession()("ephemeral-inference");
  const projects = async () => [
    { tmuxSession: "work", windows: [
      { opencodeSessionId: "ceo-convo", owner: "user" },
      { opencodeSessionId: "human-work", owner: "user" },
    ] },
  ];
  const resolve = withConversationRole(is.resolvePipelineSession, async (sid) => sid === "ceo-convo");
  const convo = await resolve("ceo-convo", projects);
  assert.equal(convo.owner, "cto");
  assert.equal(convo.role, "cto_conversation");
  const internal = await resolve("ephemeral-inference", projects);
  assert.equal(internal.owner, "cto");
  assert.equal(internal.role, "cto_internal");
  const human = await resolve("human-work", projects);
  assert.equal(human.owner, "user");
  assert.equal(human.role, undefined);
  assert.deepEqual(await resolve("ses-mystery", async () => []), { owner: "unknown" });
  assert.deepEqual(await resolve("", projects), { owner: "unknown" });
  await assert.rejects(withConversationRole(is.resolvePipelineSession, async () => { throw new Error("binding-unreadable"); })("any", projects), /binding-unreadable/);
});

test("event provenance: a human CEO instruction updates presence WITHOUT becoming evidence or segmentation input; ephemeral sessions do neither", async () => {
  let observations = 0;
  const engine = createCtoEngine({
    configGet: async () => ({ ctoEnabled: false }),
    getSessionInfo: async (sid) =>
      sid === "ceo-convo"
        ? { owner: "cto", role: "cto_conversation" }
        : { owner: "cto", role: "cto_internal" },
    segmenterOverride: { observe: () => { observations++; } },
    now: () => 1_000_000,
  });
  engine.observeEvent({ type: "user.message.created", properties: { sessionID: "ceo-convo", message: { role: "user", text: "CEO instruction" } } });
  await new Promise((r) => setTimeout(r, 30));
  const after = engine.getPresence();
  assert.ok(after.lastSeen >= 1_000_000, "a human CEO instruction counts as CEO presence");
  assert.equal(observations, 0, "the conversation is never segmentation input");

  const beforeEphemeral = engine.getPresence();
  engine.observeEvent({ type: "user.message.created", properties: { sessionID: "ephemeral-inference", message: { role: "user", text: "internal" } } });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(engine.getPresence(), beforeEphemeral, "ephemeral cto activity is not presence");
  assert.equal(observations, 0);
});
