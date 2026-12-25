// One conversation across handoffs (spec 2026-12-25-handoff-one-conversation.md §2, §5, §6).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createThreadResolver, isHandoffText, stampThreadIds } from "./thread.mjs";
import { emptyState } from "./state.mjs";
import { Crash, FULL_BODY, createWorld, settle } from "./testWorld.mjs";

/** A disk already holding the replacement chain ses_1 → … → ses_n (oldest first). */
function chain(w, n) {
  const s = emptyState();
  const id = (i) => `ses_${i}`;
  for (let i = 1; i < n; i++) {
    (s.links[id(i)] ??= { branches: [] }).replacedBy = id(i + 1);
    (s.links[id(i + 1)] ??= { branches: [] }).replaces = id(i);
  }
  w.disk.json = JSON.stringify(s);
  return s;
}
const ids = (t) => t.parts.map((p) => p.sessionId);

test("a ten-session chain answers thread:get without a single opencode call", () => {
  const w = createWorld();
  chain(w, 10);
  const calls = [];
  const counting = new Proxy({}, { get: (_t, name) => async () => void calls.push(name) });
  const engine = w.build({ oc: counting });
  const all = Array.from({ length: 10 }, (_, i) => `ses_${i + 1}`);
  for (const asked of ["ses_1", "ses_5", "ses_10"]) {
    const t = engine.thread(asked);
    assert.deepEqual(t, { threadId: "ses_1", liveSessionId: "ses_10", parts: all.map((sessionId) => ({ sessionId })), handoff: null }, asked);
  }
  assert.deepEqual(calls, []);
});

test("a branch is its own conversation", () => {
  const w = createWorld();
  const s = chain(w, 2);
  s.links.ses_2.branches = ["ses_b"];
  s.links.ses_b = { branchedFrom: "ses_2", branches: [] };
  w.disk.json = JSON.stringify(s);
  const t = w.build().thread("ses_b");
  assert.equal(t.threadId, "ses_b");
  assert.deepEqual(ids(t), ["ses_b"]);
  assert.deepEqual(ids(w.build().thread("ses_1")), ["ses_1", "ses_2"]);
});

test("a chain above 50 earlier parts is cut, and keeps the oldest session as its threadId", () => {
  const w = createWorld();
  chain(w, 60);
  const t = w.build().thread("ses_30");
  assert.equal(t.threadId, "ses_1");
  assert.equal(t.liveSessionId, "ses_60");
  assert.equal(t.parts.length, 51);
  assert.equal(t.parts[0].sessionId, "ses_10");
});

test("a cycle of links ends, listing each session once", () => {
  const w = createWorld();
  const s = chain(w, 3);
  s.links.ses_3.replacedBy = "ses_1";
  s.links.ses_1.replaces = "ses_3";
  w.disk.json = JSON.stringify(s);
  assert.deepEqual([...ids(w.build().thread("ses_2"))].sort(), ["ses_1", "ses_2", "ses_3"]);
});

function started(w) {
  w.addSession("ses_old", { title: "Fix the login" });
  w.addSession("ses_pred", { title: "Fix the login" });
  w.addWindow("proj", 1, "login", "ses_pred");
  const s = emptyState();
  s.links.ses_old = { replacedBy: "ses_pred", branches: [] };
  s.links.ses_pred = { replaces: "ses_old", branches: [] };
  w.disk.json = JSON.stringify(s);
}
const windows = (w, engine) =>
  stampThreadIds([{ tmuxSession: "proj", windows: w.windows.map((x) => ({ index: x.windowIndex, opencodeSessionId: x.sid })) }], engine.threadResolver())[0].windows;

const STEPS = ["fence", "create", "prepare", "send-attempt", "send", "attach", "link", "ownership", "committed", "release-post"];

test("the window's threadId is the same at every step of a start", async () => {
  const w = createWorld();
  started(w);
  const seen = [];
  let engine;
  const check = (at) => seen.push([at, windows(w, engine)[0].threadId]);
  engine = w.build({ hooks: { step: async (name) => check(name) } });
  await engine.create({ sessionId: "ses_pred", trigger: "agent", action: "handoff", body: FULL_BODY });
  // a message sent while it starts is held, so the release step runs too
  const send = w.tmux.restamp;
  w.tmux.restamp = async (...a) => {
    await send(...a);
    check("window moved"); // the gap: the window shows the new session, no link yet
    await engine.admitPrompt({ sessionId: "ses_pred", text: "one more thing" });
  };
  await engine.onTurnEnd("ses_pred", { success: true });
  await settle();
  check("done");
  assert.notEqual(w.windows[0].sid, "ses_pred");
  for (const step of [...STEPS, "window moved"]) assert.ok(seen.some(([at]) => at === step), `${step} ran`);
  assert.deepEqual(seen.filter(([, t]) => t !== "ses_old"), []);
});

test("the window's threadId survives a crash between moving the window and writing the link", async () => {
  const w = createWorld();
  started(w);
  const engine = w.build({ hooks: { step: async (name) => { if (name === "attach") throw new Crash(name); } } });
  await engine.create({ sessionId: "ses_pred", trigger: "agent", action: "handoff", body: FULL_BODY });
  await engine.onTurnEnd("ses_pred", { success: true });
  const succ = w.windows[0].sid;
  assert.notEqual(succ, "ses_pred");
  const booted = w.build();
  assert.equal(booted.successorOf("ses_pred"), null, "no link yet");
  assert.equal(windows(w, booted)[0].threadId, "ses_old");
  assert.deepEqual(ids(booted.thread(succ)), ["ses_old", "ses_pred", succ]);
  assert.equal(booted.thread("ses_pred").liveSessionId, succ);
});

test("the new session is created with the old one's title", async () => {
  const w = createWorld();
  started(w);
  const engine = w.build();
  await engine.create({ sessionId: "ses_pred", trigger: "agent", action: "handoff", body: FULL_BODY });
  await engine.onTurnEnd("ses_pred", { success: true });
  assert.equal(w.created[0].title, "Fix the login");
});

test("the handoff row follows the record", async () => {
  const w = createWorld({ mode: "suggest" });
  started(w);
  const engine = w.build();
  assert.equal(engine.thread("ses_pred").handoff, null);
  // asked for while the agent works
  w.active.add("ses_pred");
  const rec = await engine.create({ sessionId: "ses_pred", trigger: "button" });
  assert.deepEqual(engine.thread("ses_old").handoff, { id: rec.id, state: "waiting", paused: false });
  w.active.delete("ses_pred");
  w.failures.generate.push({}, {});
  await engine.onTurnEnd("ses_pred", { success: true });
  const failed = engine.thread("ses_pred").handoff;
  assert.equal(failed.state, "failed");
  assert.equal(failed.paused, false);
  assert.match(failed.reason, /couldn't write/);
  await engine.retry(rec.id);
  await settle();
  assert.deepEqual(engine.thread("ses_pred").handoff, { id: rec.id, state: "suggested", paused: false });
  await engine.dismiss(rec.id);
  assert.equal(engine.thread("ses_pred").handoff, null);
});

test("a handoff that will start is running while written and started; a suggestion being written shows nothing", async () => {
  const w = createWorld();
  started(w);
  const seen = [];
  let engine;
  w.generateText = () => (seen.push(engine.thread("ses_pred").handoff?.state ?? null), FULL_BODY);
  engine = w.build({ hooks: { step: async () => seen.push(engine.thread("ses_pred").handoff?.state ?? null) } });
  await engine.create({ sessionId: "ses_pred", trigger: "agent", action: "handoff" });
  assert.equal(engine.thread("ses_pred").handoff.state, "waiting");
  await engine.onTurnEnd("ses_pred", { success: true });
  await settle();
  // every step up to "committed" (the last one runs after the record is done)
  assert.ok(seen.length > 3);
  assert.deepEqual([...new Set(seen.slice(0, 4))], ["running"]);

  const w2 = createWorld({ mode: "suggest" });
  started(w2);
  let during = "unset";
  const e2 = w2.build();
  w2.generateText = () => ((during = e2.thread("ses_pred").handoff), FULL_BODY);
  await e2.create({ sessionId: "ses_pred", trigger: "button" });
  await settle();
  assert.equal(during, null);
  assert.equal(e2.thread("ses_pred").handoff.state, "suggested");
});

test("the link keeps the handoff message's id, also once the record is gone", async () => {
  const w = createWorld();
  started(w);
  const engine = w.build();
  await engine.create({ sessionId: "ses_pred", trigger: "agent", action: "handoff", body: FULL_BODY });
  await engine.onTurnEnd("ses_pred", { success: true });
  const succ = w.windows[0].sid;
  const messageId = w.acceptedIds(succ)[0];
  assert.deepEqual(engine.handoffMessageOf(succ), { id: messageId });
  const disk = JSON.parse(w.disk.json);
  disk.records = {};
  w.disk.json = JSON.stringify(disk);
  assert.deepEqual(w.build().handoffMessageOf(succ), { id: messageId });
});

test("at boot an older link gets the id from its record; without a record the headings decide", () => {
  const w = createWorld();
  const s = chain(w, 4);
  const record = (n, disposition) => ({ id: `hof_${n}`, fromSessionId: `ses_${n - 1}`, successorId: `ses_${n}`, state: "committed", how: "clear", disposition, messageId: disposition === "send" ? `msg_${n}` : undefined, createdAt: 1, updatedAt: 1 });
  s.records = { hof_2: record(2, "send"), hof_3: record(3, "draft") };
  w.disk.json = JSON.stringify(s);
  const engine = w.build();
  assert.deepEqual(engine.handoffMessageOf("ses_2"), { id: "msg_2" });
  assert.equal(engine.handoffMessageOf("ses_3"), null, "Edit first: the text is mixed into the user's own message");
  assert.deepEqual(engine.handoffMessageOf("ses_4"), { byHeadings: true });
  assert.equal(engine.handoffMessageOf("ses_1"), null, "the oldest session continues nothing");
});

test("a message with carried-over context is not a handoff message", () => {
  const facts = "\n\n## Context from the previous session\n- (observed) branch: x";
  assert.equal(isHandoffText(FULL_BODY), true);
  assert.equal(isHandoffText(`${FULL_BODY}${facts}`), true);
  assert.equal(isHandoffText(`${FULL_BODY}\n\n---\n\n## Context from the previous session`), true);
  assert.equal(isHandoffText(`${FULL_BODY}${facts}\n\n---\n\nnow fix the tests`), false);
  assert.equal(isHandoffText("## Goal\nonly one heading"), false);
  const state = emptyState();
  assert.equal(createThreadResolver(state)("ses_x").threadId, "ses_x");
});
