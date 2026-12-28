// A full conversation hands off BEFORE opencode compacts it (docs/superpowers/specs/2026-12-28-handoff-before-compaction.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { COOLDOWN_MS } from "./policy.mjs";
import { FULL_BODY, createWorld, settle, standardWorld } from "./testWorld.mjs";

const OPUS = { providerID: "anthropic", modelID: "claude-opus-4-8" };
const emit = (w, sid, type, properties = {}) => w.engine.observeEvent({ type, properties: { sessionID: sid, ...properties } });
const step = (w, sid, ctx, model = OPUS) => emit(w, sid, "session.next.step.ended", { tokens: { input: ctx, cache: { read: 0, write: 0 } }, ...model });
async function turn(w, sid = "ses_p", { ctx = 250_000, failed = false } = {}) {
  emit(w, sid, "session.status", { status: { type: "busy" } });
  step(w, sid, ctx);
  if (failed) emit(w, sid, "session.error", { error: { name: "ApiError" } });
  emit(w, sid, "session.idle");
  await settle(20);
}
const records = (w, sid = "ses_p") => Object.values(w.engine._state.records).filter((r) => r.fromSessionId === sid);
const notHandedOff = (w) => w.logs.filter((l) => l.includes("was not handed off"));
async function restart(w) {
  w.engine = w.build();
  await w.engine.recover();
  await settle(40);
}
/** A conversation with no tmux window. */
function windowless(sideChats = []) {
  const w = createWorld();
  w.addSession("ses_p");
  w.engine = w.build({ isSideChat: (sid) => sideChats.includes(sid) || sideChats.includes(w.engine._state.links[sid]?.replaces) });
  return w;
}

// 1 ---- side chats
test("a side chat has no window and is handed off all the same, and so is its successor", async () => {
  const w = windowless(["ses_p"]);
  await turn(w);
  const [rec] = records(w);
  assert.equal(rec.state, "committed");
  assert.equal(w.accepted(rec.successorId).length, 1);
  w.addSession(rec.successorId);
  w.clock += COOLDOWN_MS + 1;
  await turn(w, rec.successorId);
  assert.equal(records(w, rec.successorId)[0]?.state, "committed");
});

test("any other conversation with no window is still left alone, and the log says why", async () => {
  const w = windowless([]);
  await turn(w);
  assert.equal(records(w).length, 0);
  assert.equal(notHandedOff(w).length, 1);
  assert.match(notHandedOff(w)[0], /ses_p .*250000 of 240000.*no window/);
});

// 2 ---- the new session's cooldown
/** ses_p handed off; its successor's first measured step is `first` tokens. */
async function successor(first) {
  const w = standardWorld();
  await turn(w);
  const succ = records(w)[0].successorId;
  w.addSession(succ);
  w.first = first;
  w.engine = w.build({ gather: { facts: async () => null, measureContext: async () => null, firstContext: async () => (w.firstReads++, w.first) } });
  w.firstReads = 0;
  return { w, succ };
}

test("a new session that really grew (half the budget) is handed off inside the 30 minutes", async () => {
  const { w, succ } = await successor(60_000);
  await turn(w, succ, { ctx: 250_000 });
  assert.equal(records(w, succ)[0]?.state, "committed");
});

test("a session that starts out near or over budget never loops unattended", async () => {
  for (const first of [230_000, 260_000]) {
    const { w, succ } = await successor(first);
    for (let i = 0; i < 4; i++) await turn(w, succ, { ctx: 265_000 + i * 20_000 }); // up to 325k: under first + 120k
    assert.equal(records(w, succ).length, 0, `starting at ${first}`);
    assert.match(notHandedOff(w).at(-1), /started recently/);
  }
});

test("the first step is read only when the cooldown is all that blocks, and an unreadable one keeps the cooldown", async () => {
  const { w, succ } = await successor(undefined);
  await turn(w, succ, { ctx: 100_000 });
  await turn(w, succ, { ctx: 250_000, failed: true });
  assert.equal(w.firstReads, 0);
  await turn(w, succ, { ctx: 250_000 });
  assert.equal(w.firstReads, 1);
  w.engine = w.build({ gather: { facts: async () => null, measureContext: async () => null, firstContext: async () => { throw new Error("unreadable"); } } });
  await turn(w, succ, { ctx: 250_000 });
  assert.equal(records(w, succ).length, 0);
});

// 3 ---- an automatic attempt cut by a restart
for (const mode of ["auto", "suggest"]) {
  test(`${mode}: an automatic attempt cut by a restart leaves no card and no cooldown, and the next turn end tries again`, async () => {
    const w = standardWorld({ mode });
    const write = w.generateText;
    w.generateText = () => new Promise(() => {});
    await turn(w);
    assert.equal(records(w)[0].state, "generating");
    w.published.length = 0;
    w.generateText = write;
    await restart(w);
    assert.deepEqual(records(w), []);
    assert.equal(w.published.at(-1).payload.state, "cancelled");
    await turn(w);
    assert.equal(records(w)[0]?.state, mode === "auto" ? "committed" : "ready");
  });
}

test("the ready card a cut automatic attempt had replaced comes back", async () => {
  const w = standardWorld();
  const first = await w.engine.create({ sessionId: "ses_p", trigger: "user" });
  await settle(10);
  w.engine._state.records[first.id].trigger = "auto";
  w.generateText = () => new Promise(() => {});
  await turn(w);
  assert.equal(w.engine.get(first.id).state, "cancelled");
  await restart(w);
  assert.equal(w.engine.get(first.id).state, "ready");
});

test("a failure an older version stored as interrupted by a restart blocks nothing", async () => {
  const w = standardWorld();
  w.failures.generate.push({}, {});
  await turn(w);
  records(w)[0].reason = "interrupted by a restart";
  await turn(w);
  assert.equal(records(w).filter((r) => r.state === "committed").length, 1);
});

// 4 ---- a genuine failure
test("a failed attempt is tried again inside the cooldown only once the context grew by a sixth of the budget", async () => {
  const w = standardWorld();
  w.failures.generate.push({}, {});
  await turn(w, "ses_p", { ctx: 250_000 });
  await turn(w, "ses_p", { ctx: 289_999 });
  assert.equal(records(w).length, 1);
  assert.match(notHandedOff(w).at(-1), /earlier attempt failed/);
  await turn(w, "ses_p", { ctx: 290_000 }); // 250k + 240k / 6
  assert.equal(records(w).filter((r) => r.state === "committed").length, 1);
});

// 5 ---- a turn that was running at a restart
test("a turn that began before the restart counts from its next step, once, also when the step names no model", async () => {
  for (const model of [OPUS, {}]) {
    const w = standardWorld();
    w.measure = { tokens: 250_000, ...OPUS };
    step(w, "ses_p", 250_000, model);
    emit(w, "ses_p", "session.status", { status: { type: "idle" } });
    emit(w, "ses_p", "session.idle");
    emit(w, "ses_p", "session.idle");
    await settle(20);
    assert.equal(records(w).length, 1);
    assert.equal(records(w)[0].state, "committed");
  }
});

test("right after a restart the model windows aren't loaded yet: the turn end waits for them", async () => {
  const w = standardWorld();
  let limit = null;
  w.engine = w.build({ contextLimitFor: () => limit, loadContextLimits: async () => void (limit = 400_000) });
  await turn(w);
  assert.equal(records(w)[0]?.state, "committed");
});

// 6 ---- how an unheard turn ended
const planned = (w, body = FULL_BODY) => w.engine.create({ sessionId: "ses_p", trigger: "agent", action: "handoff", body });
const succeeded = (w, at = w.clock + 1) => w.turnEnds.set("ses_p", { outcome: "succeeded", at });

for (const [label, arrange, handedOff] of [
  ["it succeeded", (w) => succeeded(w), true],
  ["it failed", (w) => w.turnEnds.set("ses_p", { outcome: "failed", at: w.clock + 1 }), false],
  ["the success is an earlier turn's", (w) => succeeded(w, 1), false],
  ["opencode can't say", (w) => w.turnEnds.set("ses_p", new Error("unreadable")), false],
]) {
  const check = (w) => {
    if (handedOff) assert.equal(records(w)[0].state, "committed");
    else {
      assert.equal(records(w)[0].state, "ready");
      assert.equal(w.created.length, 0);
    }
  };
  test(`asked for, its turn ended while the box was down: ${label}`, async () => {
    const w = standardWorld();
    await planned(w);
    arrange(w);
    await restart(w);
    check(w);
  });
  test(`asked for, its turn's end never heard: ${label}`, async () => {
    const w = standardWorld();
    await planned(w);
    arrange(w);
    await w.engine.maintain();
    await w.engine.maintain();
    await settle(20);
    check(w);
  });
}

test("asked for with a complete text, the turn still running at the restart: it waits for that turn", async () => {
  const w = standardWorld();
  await planned(w);
  w.active.add("ses_p");
  await restart(w);
  assert.equal(records(w)[0].state, "requested");
  assert.equal(w.generateCalls.length, 0);
  w.active.delete("ses_p");
  emit(w, "ses_p", "session.idle");
  await settle(40);
  assert.equal(records(w)[0].state, "committed");
});

// 7 ---- what the plugin is told
test("policyFor tells the plugin a subagent can't hand off, looking it up only when over budget", async () => {
  const w = standardWorld();
  let lookups = 0;
  w.addSession("ses_child", { parentID: "ses_p" });
  const read = w.sessions.get.bind(w.sessions);
  w.sessions.get = (id) => (id === "ses_child" && lookups++, read(id));
  step(w, "ses_child", 200_000);
  assert.equal((await w.engine.policyFor("ses_child")).canHandoff, undefined);
  assert.equal(lookups, 0);
  step(w, "ses_child", 240_000);
  assert.equal((await w.engine.policyFor("ses_child")).canHandoff, false);
  step(w, "ses_p", 250_000);
  assert.equal((await w.engine.policyFor("ses_p")).canHandoff, undefined);
});

// 8 ---- one log line
test("an over-budget turn that isn't handed off says why once; an under-budget one says nothing", async () => {
  const w = standardWorld();
  await turn(w, "ses_p", { ctx: 100_000, failed: true });
  assert.equal(notHandedOff(w).length, 0);
  await turn(w, "ses_p", { failed: true });
  assert.equal(notHandedOff(w).length, 1);
  assert.match(notHandedOff(w)[0], /didn't succeed/);
  const s = standardWorld({ mode: "suggest" });
  await turn(s, "ses_p", { failed: true });
  assert.equal(notHandedOff(s).length, 0);
});
