import { test } from "node:test";
import assert from "node:assert/strict";
import { COOLDOWN_MS } from "./policy.mjs";
import { FULL_BODY, createWorld, settle, standardWorld } from "./testWorld.mjs";

const OPUS = { providerID: "anthropic", modelID: "claude-opus-4-8" };

/** Replay the lifecycle events of one turn: busy → a step that ends with `ctx` tokens → (error) → idle. */
async function turn(engine, sid, { ctx = 250_000, outcome = "ok", model = OPUS, steps = true } = {}) {
  const ev = (type, properties) => engine.observeEvent({ type, properties: { sessionID: sid, ...properties } });
  ev("session.status", { status: { type: "busy" } });
  if (steps) ev("session.next.step.ended", { tokens: { input: ctx, cache: { read: 0, write: 0 } }, ...model });
  if (outcome === "aborted") ev("session.error", { error: { name: "MessageAbortedError" } });
  if (outcome === "failed") ev("session.error", { error: { name: "ApiError" } });
  ev("session.status", { status: { type: "idle" } });
  ev("session.idle", {});
  await settle(10);
}
const records = (w, sid = "ses_p") => Object.values(w.engine._state.records).filter((r) => r.fromSessionId === sid);

test("auto mode: a successful turn over budget starts a replacement and sends the handoff — the work continues with no message from the user", async () => {
  const w = standardWorld();
  await turn(w.engine, "ses_p");
  const [rec] = records(w);
  assert.equal(rec.trigger, "auto");
  assert.equal(rec.kind, "auto");
  assert.equal(rec.state, "committed");
  assert.equal(rec.how, "clear");
  assert.equal(rec.disposition, "send");
  assert.equal(w.generateCalls.length, 1);
  const sent = w.accepted(rec.successorId);
  assert.equal(sent.length, 1, "the handoff itself is the successor's first message");
  assert.ok(sent[0].text.includes("## Goal"));
  assert.equal(w.windows[0].sid, rec.successorId);
  assert.equal(w.engine._state.continuations[rec.successorId].preamble, undefined, "nothing is held for a later message");
});

test("no trigger: under budget, aborted turn, errored turn, drain-abort", async () => {
  for (const [label, opts] of [["under budget", { ctx: 150_000 }], ["aborted", { outcome: "aborted" }], ["errored", { outcome: "failed" }]]) {
    const w = standardWorld();
    await turn(w.engine, "ses_p", opts);
    assert.equal(records(w).length, 0, label);
  }
});

test("a turn's end fires once even though opencode reports idle twice; an idle with no busy before it is ignored", async () => {
  const w = standardWorld();
  await turn(w.engine, "ses_p");
  w.engine.observeEvent({ type: "session.idle", properties: { sessionID: "ses_p" } });
  await settle();
  assert.equal(records(w).length, 1);
  const w2 = standardWorld();
  w2.engine.observeEvent({ type: "session.idle", properties: { sessionID: "ses_p" } });
  await settle();
  assert.equal(records(w2).length, 0);
});

test("suggest mode makes a ready card and never starts; off mode does nothing", async () => {
  const s = standardWorld({ mode: "suggest" });
  await turn(s.engine, "ses_p");
  const [rec] = records(s);
  assert.equal(rec.state, "ready");
  assert.equal(rec.kind, "suggest");
  assert.equal(rec.trigger, "auto");
  assert.equal(s.created.length, 0);
  const o = standardWorld({ mode: "off" });
  await turn(o.engine, "ses_p");
  assert.equal(records(o).length, 0);
  assert.equal(o.generateCalls.length, 0);
});

test("a window is required to take over in auto mode; an excluded session is never handed off", async () => {
  const w = createWorld();
  w.addSession("ses_p");
  w.engine = w.build();
  await turn(w.engine, "ses_p");
  assert.equal(records(w).length, 0, "no window → nothing to take over");
  const x = standardWorld();
  x.engine = x.build({ isExcluded: async () => true });
  await turn(x.engine, "ses_p");
  assert.equal(records(x).length, 0);
});

test("a running background job's own session: the armed trigger never applies to a manta-owned job (even with box default suggest); an opencode-owned one keeps today's rules", async () => {
  const a = standardWorld();
  a.engine = a.build({ isJobSession: async () => true });
  await turn(a.engine, "ses_p");
  assert.equal(records(a).length, 0, "auto: skipped for any running job");
  const s = standardWorld({ mode: "suggest" });
  s.engine = s.build({ runningJobOwner: async () => "manta" });
  await turn(s.engine, "ses_p");
  assert.equal(records(s).length, 0, "the job rule makes it auto, and the armed trigger never applies to a manta job");
  assert.equal(s.generateCalls.length, 0);
  const adopted = standardWorld({ mode: "suggest" });
  adopted.engine = adopted.build({ runningJobOwner: async () => "opencode" });
  await turn(adopted.engine, "ses_p");
  assert.equal(records(adopted)[0]?.state, "ready", "an adopted (opencode-owned) session: suggest still offers a card");
});

test("a routine run's session (metadata manta.routineId) never auto-hands off, even over budget in auto mode", async () => {
  const w = createWorld();
  w.addSession("ses_p", { metadata: { manta: { internal: true, routineId: "ab12cd34", runId: "0123456789" } } });
  w.addWindow("proj", 3, "work", "ses_p");
  w.engine = w.build();
  await turn(w.engine, "ses_p");
  assert.equal(records(w).length, 0);
  assert.equal(w.generateCalls.length, 0, "no full-history generation was paid for");
  // an ordinary session next to it still hands off
  const x = standardWorld();
  x.addSession("ses_q", { metadata: { manta: { internal: true } } });
  await turn(x.engine, "ses_p");
  assert.equal(records(x).length, 1);
});

for (const [label, manta] of [
  ["knowledgeTrial", { internal: true, knowledgeTrial: "ses_trial" }],
  ["knowledgeCurator", { internal: true, knowledgeCurator: "batch_1" }],
  ["agentTrial", { internal: true, agentTrial: "tr_0123456789ab" }],
]) {
  test(`a knowledge or trial session (metadata manta.${label}) never auto-hands off`, async () => {
    const w = createWorld();
    w.addSession("ses_p", { metadata: { manta } });
    w.addWindow("proj", 3, "work", "ses_p");
    w.engine = w.build();
    await turn(w.engine, "ses_p");
    assert.equal(records(w).length, 0);
    assert.equal(w.generateCalls.length, 0, "no full-history generation was paid for");
  });
}

test("cooldown: a session created by a handoff is not handed off again for 30 minutes", async () => {
  const w = standardWorld();
  await turn(w.engine, "ses_p");
  const succ = records(w)[0].successorId;
  w.addSession(succ);
  await turn(w.engine, succ, { ctx: 260_000 });
  assert.equal(records(w, succ).length, 0, "inside the cooldown");
  w.clock += COOLDOWN_MS + 1;
  await turn(w.engine, succ, { ctx: 260_000 });
  assert.equal(records(w, succ).length, 1, "after it");
});

// A queued message or a background result often starts the next turn as soon as one ends.
for (const [label, busy, quiet] of [
  ["the next turn already running", (w) => w.active.add("ses_p"), (w) => w.active.delete("ses_p")],
  ["a message waiting in the inbox", (w) => w.inbox.set("ses_p", [{ id: "msg_q" }]), (w) => w.inbox.delete("ses_p")],
]) {
  test(`busy at turn end (${label}): the automatic attempt leaves no card and no cooldown, and the next quiet turn end hands off`, async () => {
    const w = standardWorld();
    busy(w);
    await turn(w.engine, "ses_p");
    assert.deepEqual(records(w), []);
    assert.equal(w.generateCalls.length, 0);
    assert.equal(w.published.at(-1).payload.state, "cancelled", "clients are told to drop the preparing card");
    assert.deepEqual(JSON.parse(w.disk.json).records, {});
    quiet(w);
    await turn(w.engine, "ses_p");
    assert.equal(records(w)[0]?.state, "committed");
  });
}

test("an automatic attempt that paid for a generation and failed keeps its card and cools down", async () => {
  const w = standardWorld();
  w.failures.generate.push({}, {});
  await turn(w.engine, "ses_p");
  assert.equal(records(w)[0].state, "failed");
  await turn(w.engine, "ses_p");
  assert.equal(records(w).length, 1, "inside the cooldown");
  assert.equal(w.generateCalls.length, 2);
  w.clock += COOLDOWN_MS + 1;
  await turn(w.engine, "ses_p");
  assert.equal(records(w).length, 2, "after it");
});

test("closing a failed automatic card keeps its cooldown, also across a restart; closing a ready one starts none", async () => {
  const w = standardWorld();
  w.failures.generate.push({}, {});
  await turn(w.engine, "ses_p");
  w.clock += COOLDOWN_MS - 1000;
  await w.engine.dismiss(records(w)[0].id);
  await turn(w.engine, "ses_p");
  w.engine = w.build();
  await turn(w.engine, "ses_p");
  assert.equal(w.generateCalls.length, 2, "inside the cooldown: nothing new is paid for");
  assert.equal(records(w).length, 1);
  w.clock += 1001;
  await turn(w.engine, "ses_p");
  assert.equal(records(w).length, 2, "after it, counted from the failure");

  const r = standardWorld();
  const ready = await r.engine.create({ sessionId: "ses_p", trigger: "user" });
  await settle();
  r.engine._state.records[ready.id].trigger = "auto";
  await r.engine.dismiss(ready.id);
  await turn(r.engine, "ses_p");
  assert.equal(records(r).find((x) => x.id !== ready.id)?.state, "committed");
});

test("a handoff the user started keeps its message when the conversation is busy", async () => {
  const w = standardWorld();
  w.inbox.set("ses_p", [{ id: "msg_q" }]);
  const rec = await w.engine.create({ sessionId: "ses_p", trigger: "user" });
  await settle(10);
  assert.equal(w.engine.get(rec.id).state, "failed");
  assert.match(w.engine.get(rec.id).reason, /wasn't idle/);
});

test("only in-flight records (requested / generating / starting) block a new automatic attempt", async () => {
  for (const state of ["requested", "generating", "starting"]) {
    const w = standardWorld();
    const rec = await w.engine.create({ sessionId: "ses_p", trigger: "agent", action: "handoff", body: "## Goal\nthin" });
    w.engine._state.records[rec.id].state = state;
    await turn(w.engine, "ses_p");
    assert.equal(records(w).length, 1, `${state} blocks a second automatic record`);
    assert.ok(records(w).every((r) => r.trigger === "agent"));
  }
});

test("an auto-degraded ready card does not wedge auto mode: the next qualifying turn hands off and the old card is cancelled", async () => {
  const w = standardWorld();
  let release;
  const parked = new Promise((r) => (release = r));
  const body = w.generateText;
  w.generateText = async () => {
    await parked;
    return body;
  };
  await turn(w.engine, "ses_p");
  w.active.add("ses_p"); // something else is running when the text is ready
  release();
  await settle(10);
  const [old] = records(w);
  assert.equal(old.state, "cancelled");
  assert.equal(old.reason, "couldn't confirm the conversation is idle");
  assert.equal(w.engine.thread("ses_p").handoff, null);
  w.active.delete("ses_p");
  // a leftover card as an older version wrote it
  w.engine._state.records[old.id].state = "ready";
  w.published.length = 0;
  w.generateText = body;
  w.clock += 1; // (no successor yet, so no cooldown applies)
  await turn(w.engine, "ses_p");
  const after = records(w);
  assert.equal(after.length, 2);
  assert.equal(w.engine.get(old.id).state, "cancelled");
  const fresh = after.find((r) => r.id !== old.id);
  assert.equal(fresh.state, "committed");
  assert.ok(w.published.some((e) => e.payload.id === old.id && e.payload.state === "cancelled"), "the bus told clients to drop the card");
  assert.equal(JSON.parse(w.disk.json).records[old.id].state, "cancelled", "persisted");
});

test("a user / button / agent ready card never blocks auto and is left alone", async () => {
  for (const trigger of ["user", "agent"]) {
    const w = standardWorld();
    const card = trigger === "agent"
      ? await w.engine.create({ sessionId: "ses_p", trigger, action: "suggest", body: FULL_BODY })
      : await w.engine.create({ sessionId: "ses_p", trigger });
    await settle();
    assert.equal(w.engine.get(card.id).state, "ready");
    w.generateCalls.length = 0;
    await turn(w.engine, "ses_p");
    assert.equal(w.engine.get(card.id).state, "ready", `${trigger} card stays`);
    const auto = records(w).find((r) => r.trigger === "auto");
    assert.equal(auto.state, "committed");
  }
});

test("in suggest mode an unanswered automatic card is not regenerated every turn; a failed automatic attempt is not retried every turn", async () => {
  const w = standardWorld({ mode: "suggest" });
  await turn(w.engine, "ses_p");
  await turn(w.engine, "ses_p");
  const cards = records(w);
  assert.equal(cards.length, 1, "one card, not a fresh generation per turn");
  assert.equal(cards[0].state, "ready");
  const f = standardWorld();
  f.failures.generate.push({}, {});
  await turn(f.engine, "ses_p");
  assert.equal(records(f)[0].state, "failed");
  await turn(f.engine, "ses_p");
  assert.equal(records(f).length, 1, "no retry loop: a failed generation costs a full-history call");
  f.clock += COOLDOWN_MS + 1;
  await turn(f.engine, "ses_p");
  assert.equal(records(f).length, 2);
});

test("a turn is running when the handoff is ready: the automatic start is withdrawn", async () => {
  const w = standardWorld();
  let release;
  const parked = new Promise((r) => (release = r));
  w.generateText = async () => {
    await parked;
    return "## Goal\nx\n## Current state\n## Decisions (and why)\n## Dead ends tried\n## Next step\n## Open questions";
  };
  await turn(w.engine, "ses_p");
  assert.equal(records(w)[0].state, "generating");
  await w.engine.admitPrompt({ sessionId: "ses_p", text: "wait, one more thing" }); // waits
  w.active.add("ses_p");
  release();
  await settle(10);
  const [rec] = records(w);
  assert.equal(rec.state, "cancelled");
  assert.equal(rec.reason, "couldn't confirm the conversation is idle");
  assert.equal(w.engine.thread("ses_p").handoff, null);
  assert.equal(w.created.length, 0);
  assert.equal(w.acceptedIds("ses_p").length, 1, "their message went to the conversation they are still in");
});

test("a compaction (or any other operation) owning the session blocks the automatic trigger", async () => {
  const w = standardWorld();
  assert.ok(w.engine.acquireOperation("ses_p", "compaction"));
  await turn(w.engine, "ses_p");
  assert.equal(records(w).length, 0);
});

test("context measurement falls back to the transcript when no step was seen (e.g. right after a restart)", async () => {
  const w = standardWorld();
  w.engine = w.build({ gather: { facts: async () => null, measureContext: async () => ({ tokens: 300_000, ...OPUS }) } });
  await turn(w.engine, "ses_p", { steps: false });
  assert.equal(records(w).length, 1);
});

test("with a known window the budget is 60% of it for every model; with no known window there is no automatic handoff, whatever the model is called", async () => {
  const known = standardWorld(); // window 400k → 240k
  await turn(known.engine, "ses_p", { ctx: 120_000, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" } });
  assert.equal(records(known).length, 0, "120k is under 60% of a 400k window, whatever the model is called");
  const unknown = standardWorld();
  unknown.engine = unknown.build({ contextLimitFor: () => null });
  await turn(unknown.engine, "ses_p", { ctx: 250_000, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" } });
  assert.equal(records(unknown).length, 0, "unknown window: no budget, so no automatic trigger (a small-sounding name is no budget)");
  const opus = standardWorld();
  opus.engine = opus.build({ contextLimitFor: () => null });
  await turn(opus.engine, "ses_p", { ctx: 250_000 });
  assert.equal(records(opus).length, 0, "…and a frontier-sounding one is none either");
  assert.equal(await opus.engine.policyFor("ses_p"), null, "the plugin is told there is no budget");
});

test("the automatic handoff carries the labelled facts into the successor's first message", async () => {
  const w = standardWorld();
  w.engine = w.build({ gather: { facts: async () => ({ predecessor: { id: "ses_p", title: "T" }, editedFiles: ["/proj/x.ts"], constraints: { items: ["no emojis"], at: 5 } }), measureContext: async () => null } });
  await turn(w.engine, "ses_p");
  const succ = records(w)[0].successorId;
  const pre = w.accepted(succ)[0].text;
  assert.match(pre, /- \(observed\) files this session edited: 1/);
  assert.match(pre, /- \(inferred\) standing instructions/);
});

test("policyFor: authoritative per session — measurement, budget, time and mode; null when this session was never measured", async () => {
  const w = standardWorld();
  assert.equal(await w.engine.policyFor("ses_p"), null);
  await turn(w.engine, "ses_p", { ctx: 120_000 });
  const p = await w.engine.policyFor("ses_p");
  assert.equal(p.contextTokens, 120_000);
  assert.equal(p.budget, 240_000, "60% of the 400k window");
  assert.equal(p.mode, "auto");
  assert.equal(typeof p.measuredAt, "number");
  assert.equal(await w.engine.policyFor("ses_other"), null, "never another session's numbers");
  w.mode = "off";
  assert.equal((await w.engine.policyFor("ses_p")).mode, "off");
});
