// goPinChat.mjs: a CONVERSATION on a model the user picked by hand that stopped on OpenCode Go's weekly or monthly limit asks the user, and the box carries
// out the answer (docs/superpowers/specs/2026-12-18-pinned-go-model-at-limit-ask.md US-5 / AC10 / FR-001, FR-002, FR-006, FR-008).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createConversationAsker, createChatWork } from "./goPinChat.mjs";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 18, 10, 5);
const MON = Date.UTC(2026, 11, 21, 0, 0);
const GO = "opencode-go/gpt-6-luna";
const LIMIT = { limited: true, provider: "opencode-go", label: "OpenCode Go", resetsAt: MON, window: "weekly" };
// what `usageStopEnroll` hands over when it enrols a stopped conversation
const STOPPED = (over = {}) => ({ conversation: "ses_chat", workspace: "ronda", provider: "opencode-go", model: "gpt-6-luna", window: "weekly", stoppedAt: NOW, ...over });
const CTX = (over = {}) => ({ kind: "chat", parentSessionID: "ses_chat", title: "Pricing page", agentName: "Manta", project: "ronda", ...over });

function askerRig(over = {}) {
  const calls = { asked: [], warns: [] };
  const state = { now: NOW, limit: { ...LIMIT }, picked: GO, ctx: CTX(), owned: false, askResult: { asked: true, id: "sq_1" } };
  const asker = createConversationAsker({
    ask: async (w) => {
      calls.asked.push(w);
      if (state.askError) throw state.askError;
      return state.askResult;
    },
    limitOfModel: () => state.limit,
    pickedModelOf: async () => state.picked,
    contextOf: async () => {
      if (state.ctxError) throw state.ctxError;
      return state.ctx;
    },
    ownsSession: async () => state.owned,
    now: () => state.now,
    log: { warn: (l) => calls.warns.push(l) },
    ...over,
  });
  return { asker, calls, state };
}

test("a conversation whose model the user picked by hand, stopped on Go's limit, asks: one question for that conversation, naming the model and limit", async () => {
  const r = askerRig();
  const out = await r.asker.onStopped(STOPPED());
  assert.equal(out.asked, true);
  assert.equal(r.calls.asked.length, 1);
  const w = r.calls.asked[0];
  assert.deepEqual(w.work, { kind: "chat", id: "ses_chat" });
  assert.deepEqual([w.model, w.handPicked, w.conversation, w.limit, w.project, w.parentSessionID, w.agentName], [GO, true, true, LIMIT, "ronda", "ses_chat", "Manta"]);
  assert.deepEqual(w.owner, { kind: "chat" });
});

test("an agent's own conversation keeps its owner and agent on the question", async () => {
  const r = askerRig();
  r.state.ctx = CTX({ kind: "agent-chat", agentSlug: "tech-lead", agentName: "Tech lead" });
  await r.asker.onStopped(STOPPED());
  const w = r.calls.asked[0];
  assert.deepEqual([w.owner, w.agentSlug, w.agentName], [{ kind: "agent-chat", agentSlug: "tech-lead" }, "tech-lead", "Tech lead"]);
});

test("an agent's own conversation on the agent's own pinned Go model (no pick of its own on the box) is asked; the question is the same one", async () => {
  const r = askerRig({ agentModelOf: async (slug) => (slug === "tech-lead" ? GO : null) });
  r.state.picked = null; // nobody picked a model in this conversation: it runs on the agent's model setting
  r.state.ctx = CTX({ kind: "agent-chat", agentSlug: "tech-lead", agentName: "Tech lead" });
  const out = await r.asker.onStopped(STOPPED());
  assert.equal(out.asked, true);
  const w = r.calls.asked[0];
  assert.deepEqual([w.work, w.model, w.handPicked, w.conversation, w.owner], [{ kind: "chat", id: "ses_chat" }, GO, true, true, { kind: "agent-chat", agentSlug: "tech-lead" }]);
  assert.equal((await r.asker.onStopped(STOPPED())).asked, false); // one question per episode
  assert.equal(r.calls.asked.length, 1);
});

test("an agent's conversation with no pick is not asked when the agent has no model setting (Auto), another model, or the conversation isn't an agent's", async () => {
  const auto = askerRig({ agentModelOf: async () => null });
  const other = askerRig({ agentModelOf: async () => "anthropic/claude-sonnet-5-5" }); // Auto sent it to Go; the agent's own setting is another model
  const plain = askerRig({ agentModelOf: async () => GO }); // a user's or lead's chat has no agent setting to read
  const pickedElsewhere = askerRig({ agentModelOf: async () => GO }); // the user picked another model by hand in this conversation
  for (const r of [auto, other, pickedElsewhere]) r.state.ctx = CTX({ kind: "agent-chat", agentSlug: "tech-lead", agentName: "Tech lead" });
  for (const r of [auto, other, plain]) r.state.picked = null;
  pickedElsewhere.state.picked = "anthropic/claude-sonnet-5-5";
  for (const r of [auto, other, plain, pickedElsewhere]) assert.equal((await r.asker.onStopped(STOPPED())).asked, false);
  assert.deepEqual([auto, other, plain, pickedElsewhere].map((r) => r.calls.asked.length), [0, 0, 0, 0]);
});

test("no question when the model wasn't picked by hand (Auto or the server's default leave no pick on the box), is another provider's, or isn't the picked one", async () => {
  const none = askerRig();
  none.state.picked = null;
  assert.equal((await none.asker.onStopped(STOPPED())).asked, false);
  const other = askerRig();
  await other.asker.onStopped(STOPPED({ provider: "claude", model: "claude-sonnet-5-5" }));
  const different = askerRig();
  different.state.picked = "anthropic/claude-sonnet-5-5"; // the box's pick for this chat is another model than the one that stopped
  await different.asker.onStopped(STOPPED());
  const noModel = askerRig();
  await noModel.asker.onStopped(STOPPED({ model: undefined }));
  assert.deepEqual([none, other, different, noModel].map((r) => r.calls.asked.length), [0, 0, 0, 0]);
});

test("no question for a subagent's session or for a task's own session (a task asks through its own path)", async () => {
  const sub = askerRig();
  sub.state.ctx = CTX({ kind: "subagent" });
  await sub.asker.onStopped(STOPPED());
  const task = askerRig();
  task.state.owned = true;
  await task.asker.onStopped(STOPPED());
  assert.deepEqual([sub.calls.asked.length, task.calls.asked.length], [0, 0]);
});

test("the same conversation stopping again in the same limit episode is looked at once; a decision not to ask is looked at again only after 10 minutes", async () => {
  const r = askerRig();
  await r.asker.onStopped(STOPPED());
  await r.asker.onStopped(STOPPED({ stoppedAt: NOW + 1000 }));
  assert.equal(r.calls.asked.length, 1, "asked once; the repeat doesn't even read the suggestions again");

  const n = askerRig();
  n.state.askResult = { asked: false, why: "no other model can run the work" };
  await n.asker.onStopped(STOPPED());
  await n.asker.onStopped(STOPPED());
  assert.equal(n.calls.asked.length, 1);
  n.state.now = NOW + 11 * 60_000;
  await n.asker.onStopped(STOPPED());
  assert.equal(n.calls.asked.length, 2);

  // a new episode (Go reset and filled up again, a week later) asks again
  const e = askerRig();
  await e.asker.onStopped(STOPPED());
  e.state.limit = { ...LIMIT, resetsAt: MON + 7 * 24 * HOUR };
  await e.asker.onStopped(STOPPED());
  assert.equal(e.calls.asked.length, 2);
});

test("a failing read or ask is a warning, never a throw: the conversation stays stopped as before", async () => {
  const a = askerRig();
  a.state.ctxError = new Error("session read failed");
  assert.deepEqual(await a.asker.onStopped(STOPPED()), { asked: false, why: "the question couldn't be written" });
  assert.ok(a.calls.warns.some((w) => /session read failed/.test(w)));
  const b = askerRig();
  b.state.askError = new Error("boom");
  assert.equal((await b.asker.onStopped(STOPPED())).asked, false);
  assert.ok(b.calls.warns.some((w) => /boom/.test(w)));
});

// ---- the work half: is it still stopped, and continue it on the chosen model ----

function workRig() {
  const calls = { order: [], delivered: [], cleared: [], picked: [] };
  const state = { exists: true, record: { conversation: "ses_chat", stoppedAt: NOW, armed: false }, deliverResult: { delivered: true, queued: false }, setModelError: null };
  const work = createChatWork({
    exists: async () => state.exists,
    stoppedRecord: async () => state.record,
    deliver: async (a) => (calls.order.push("deliver"), calls.delivered.push(a), state.deliverResult),
    clearStopped: async (id) => (calls.order.push("clear"), void calls.cleared.push(id)),
    setModel: async (id, sel) => {
      calls.order.push("setModel");
      if (state.setModelError) throw state.setModelError;
      calls.picked.push([id, sel]);
    },
    log: { warn: () => {} },
  });
  return { work, calls, state };
}

test("workState: stopped while its record is on the list; moved on once it left (it ran, or the user said no); gone when the conversation is deleted", async () => {
  const r = workRig();
  assert.equal(await r.work.workState("ses_chat"), "stopped");
  r.state.record = null;
  assert.equal(await r.work.workState("ses_chat"), "moved-on");
  r.state.exists = false;
  assert.equal(await r.work.workState("ses_chat"), "gone");
  r.state.exists = undefined; // unknown proves nothing: the record decides
  r.state.record = { conversation: "ses_chat" };
  assert.equal(await r.work.workState("ses_chat"), "stopped");
});

test("switch: sends \"Keep going\" on the chosen model, takes the conversation off the stopped list, and makes that model the conversation's own, in that order", async () => {
  const r = workRig();
  assert.deepEqual(await r.work.switch("ses_chat", "anthropic/claude-sonnet-5-5"), { ok: true });
  assert.deepEqual(r.calls.delivered, [{ sessionId: "ses_chat", text: "Keep going", model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" } }]);
  assert.deepEqual(r.calls.cleared, ["ses_chat"]);
  assert.deepEqual(r.calls.picked, [["ses_chat", { providerID: "anthropic", modelID: "claude-sonnet-5-5" }]]);
  assert.deepEqual(r.calls.order, ["deliver", "clear", "setModel"]);
});

test("switch: a conversation that is busy still counts as sent (the delivery queue sends it when it is idle)", async () => {
  const r = workRig();
  r.state.deliverResult = { delivered: false, queued: true };
  assert.deepEqual(await r.work.switch("ses_chat", "openai/gpt-6.2-sol"), { ok: true });
});

test("switch: a refused delivery leaves the list and the conversation's model as they were and says why", async () => {
  for (const refused of [{ delivered: false, queued: false, rejected: true }, { delivered: false, queued: false, dropped: true }, { delivered: false, queued: false }]) {
    const r = workRig();
    r.state.deliverResult = refused;
    const out = await r.work.switch("ses_chat", "openai/gpt-6.2-sol");
    assert.equal(out.ok, false);
    assert.match(out.error, /^The conversation couldn't take the message/);
    assert.deepEqual([r.calls.cleared, r.calls.picked], [[], []]);
  }
});

test("switch: a conversation that moved on or is gone sends nothing", async () => {
  const ran = workRig();
  ran.state.record = null;
  assert.deepEqual(await ran.work.switch("ses_chat", "x/y"), { ok: false, error: "This conversation is already running again; nothing was sent." });
  const gone = workRig();
  gone.state.exists = false;
  assert.deepEqual(await gone.work.switch("ses_chat", "x/y"), { ok: false, error: "That conversation no longer exists." });
  assert.deepEqual([ran.calls.delivered, gone.calls.delivered], [[], []]);
});

test("switch: the message went but the picker couldn't be updated: the card says so (a second answer then sends nothing, the conversation is off the list)", async () => {
  const r = workRig();
  r.state.setModelError = new Error("EACCES /home/dev/.manta/model-prefs.json");
  const out = await r.work.switch("ses_chat", "anthropic/claude-sonnet-5-5");
  assert.equal(out.ok, false);
  assert.match(out.error, /^Sent “Keep going” on anthropic\/claude-sonnet-5-5, but couldn't switch the conversation's model; pick it in the model picker\.$/);
  assert.doesNotMatch(out.error, /EACCES/);
  assert.deepEqual(r.calls.cleared, ["ses_chat"]);
});

test("switch: a model that isn't \"provider/model\" is refused before anything is sent", async () => {
  const r = workRig();
  assert.equal((await r.work.switch("ses_chat", "nonsense")).ok, false);
  assert.deepEqual(r.calls.delivered, []);
});
