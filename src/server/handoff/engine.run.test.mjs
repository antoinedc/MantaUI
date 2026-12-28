// The one-press handoff run (spec 2026-12-25-handoff-one-conversation.md §3, §4). The box waits for a quiet moment, writes the
// text and switches. Messages sent meanwhile wait (engine.queue.test.mjs); if something else moves the chat on, the run
// writes again once, then gives way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Crash, FULL_BODY, settle, standardWorld } from "./testWorld.mjs";

const MINUTE = 60_000;
const records = (w) => Object.values(w.engine._state.records).filter((r) => r.fromSessionId === "ses_p");
const row = (w, sid = "ses_p") => w.engine.thread(sid).handoff;
const press = (w) => w.engine.create({ sessionId: "ses_p", trigger: "button", action: "suggest", start: true });
const prompt = (w, id) => w.engine.admitPrompt({ sessionId: "ses_p", text: `text ${id}`, messageID: id });
/** Something the box didn't send ran in the chat (OpenCode's own result, say): the text being written is stale. */
const moveOn = (w, id) => w.timelines.set("ses_p", [...(w.timelines.get("ses_p") ?? []), { id, type: "assistant" }]);
const posts = (w, id) => w.posts.filter((p) => p.id === id).map((p) => p.target);

/** Every writing is parked until `finish()`. */
function park(w) {
  const waiting = [];
  w.generateText = () => new Promise((r) => waiting.push(r));
  return async (body = FULL_BODY) => {
    assert.ok(waiting.length > 0, "something is being written");
    waiting.shift()(body);
    await settle(30);
  };
}

async function restart(w) {
  w.pauseTimers.length = 0;
  w.timers.length = 0;
  w.engine = w.build();
  await w.engine.recover();
  await settle(30);
}

/** Not awaited: a writing that the turn end starts may be parked. */
async function turnEnd(w, success = true) {
  void w.engine.onTurnEnd("ses_p", { success });
  await settle(30);
}

/** Past the five minutes: the deadline timers come due. */
async function deadline(w) {
  w.clock += 6 * MINUTE;
  for (const fn of w.pauseTimers.splice(0)) fn();
  await settle(30);
}

/** The text is in a new session, sent once. */
function assertHandedOff(w) {
  const rec = records(w).at(-1);
  assert.equal(rec.state, "committed");
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId]);
  assert.equal(posts(w, rec.messageId).length, 1);
  return rec;
}

/** From now on `hook` (by default every inbox read) is parked until the returned function is called. */
function stall(w, hook = "beforeInbox") {
  let answer;
  const stalled = new Promise((r) => (answer = r));
  w[hook] = () => stalled;
  return async () => {
    answer();
    await settle(30);
  };
}

/** A press whose new session is being made and hasn't answered. */
async function stuckCreating() {
  const w = standardWorld();
  const answer = stall(w, "beforeCreate");
  await press(w);
  await settle(30);
  assert.equal(records(w)[0].state, "starting");
  return { w, answer };
}

// ---- one press ------------------------------------------------------------------

test("without start, create still gives a card", async () => {
  const w = standardWorld();
  await w.engine.create({ sessionId: "ses_p", trigger: "button" });
  await settle(30);
  assert.equal(records(w)[0].state, "ready");
  assert.equal(w.created.length, 0);
});

test("start on an idle chat hands off with nothing else to press, paused while it is written", async () => {
  const w = standardWorld();
  const finish = park(w);
  const rec = await press(w);
  await settle();
  assert.deepEqual(row(w), { id: rec.id, state: "running", paused: true });
  await finish();
  assertHandedOff(w);
  assert.equal(row(w), null);
});

test("pressed mid-turn it waits, typing on, and starts when the turn ends", async () => {
  const w = standardWorld();
  w.active.add("ses_p");
  const rec = await press(w);
  assert.deepEqual(row(w), { id: rec.id, state: "waiting", paused: false });
  await prompt(w, "msg_early");
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_early"]);
  w.active.delete("ses_p");
  await turnEnd(w);
  assertHandedOff(w);
});

test("another turn that has already started when this one ends is waited for too", async () => {
  const w = standardWorld();
  w.active.add("ses_p");
  const rec = await press(w);
  await turnEnd(w);
  assert.deepEqual(row(w), { id: rec.id, state: "waiting", paused: false });
  assert.equal(w.generateCalls.length, 0);
  w.active.delete("ses_p");
  await turnEnd(w);
  assertHandedOff(w);
});

test("a turn that is stopped or fails leaves a suggestion", async () => {
  const w = standardWorld();
  w.active.add("ses_p");
  const rec = await press(w);
  w.active.delete("ses_p");
  await turnEnd(w, false);
  assert.deepEqual(row(w), { id: rec.id, state: "suggested", paused: false });
  assert.equal(w.created.length, 0);
});

test("two presses while one is under way are one run and one opening message", async () => {
  const w = standardWorld();
  const finish = park(w);
  const [a, b] = await Promise.all([press(w), press(w)]);
  await settle();
  assert.equal(a.id, b.id);
  assert.equal(records(w).length, 1);
  await finish();
  assertHandedOff(w);
});

test("start is the user's: an agent can't ask for it", async () => {
  const w = standardWorld();
  await assert.rejects(w.engine.create({ sessionId: "ses_p", trigger: "agent", action: "suggest", start: true }), { code: "invalid" });
});

test("a card asked mid-turn without start shows no row: nothing will start by itself", async () => {
  const w = standardWorld();
  w.active.add("ses_p");
  await w.engine.create({ sessionId: "ses_p", trigger: "button" });
  assert.equal(row(w), null);
});

test("dismiss with silence: false removes the row and leaves suggestions on", async () => {
  const w = standardWorld({ mode: "suggest" });
  w.failures.generate.push({}, {});
  await w.engine.create({ sessionId: "ses_p", trigger: "button" });
  await settle(30);
  assert.equal(row(w).state, "failed");
  await w.engine.dismiss(records(w)[0].id, { silence: false });
  assert.equal(row(w), null);
  assert.deepEqual(w.engine._state.dismissedSessions, {});
});

test("the old session's marks are retired at the switch, once the link is on disk", async () => {
  const w = standardWorld();
  const seen = [];
  w.engine = w.build({ onReplaced: (sid) => seen.push([sid, Boolean(JSON.parse(w.disk.json).links[sid]?.replacedBy)]) });
  await press(w);
  await settle(30);
  assert.deepEqual(seen, [["ses_p", true]]);
});

test("a press never waits for a transcript measurement", async () => {
  const w = standardWorld();
  w.engine = w.build({ gather: { measureContext: () => new Promise(() => {}), messages: async () => [] } });
  const rec = await press(w);
  await settle(30);
  assert.ok(rec.id);
  assertHandedOff(w);
});

// ---- messages sent while it writes ---------------------------------------------------

test("something that runs during the writing makes the run write again when the chat is quiet", async () => {
  const w = standardWorld();
  const finish = park(w);
  const rec = await press(w);
  await settle();
  moveOn(w, "msg_a");
  w.active.add("ses_p"); // it runs
  await finish();
  assert.equal(w.created.length, 0, "the stale text is not used");
  assert.deepEqual(row(w), { id: rec.id, state: "waiting", paused: false });
  w.active.delete("ses_p");
  await turnEnd(w);
  assert.deepEqual(row(w), { id: rec.id, state: "running", paused: true });
  await finish();
  assertHandedOff(w);
  assert.equal(w.generateCalls.length, 2);
});

test("a turn that came and went during the writing also makes it write again, at once", async () => {
  const w = standardWorld();
  w.timelines.set("ses_p", [{ id: "msg_1", type: "assistant" }]);
  const finish = park(w);
  await press(w);
  await settle();
  w.timelines.get("ses_p").push({ id: "msg_2", type: "synthetic" }, { id: "msg_3", type: "assistant" }, { id: "msg_4", type: "idle" });
  await finish();
  assert.equal(w.created.length, 0);
  await finish();
  assertHandedOff(w);
  assert.equal(w.generateCalls.length, 2);
});

test("a second collision ends the run with the text as a suggestion", async () => {
  const w = standardWorld();
  const finish = park(w);
  const rec = await press(w);
  await settle();
  moveOn(w, "msg_a");
  await finish();
  moveOn(w, "msg_b");
  await finish();
  assert.equal(w.created.length, 0);
  assert.deepEqual(row(w), { id: rec.id, state: "suggested", paused: false });
  await turnEnd(w);
  assert.equal(w.generateCalls.length, 2);
});

test("an automatic handoff gets no second try", async () => {
  const w = standardWorld();
  const finish = park(w);
  w.engine.observeEvent({ type: "session.status", properties: { sessionID: "ses_p", status: { type: "busy" } } });
  w.engine.observeEvent({ type: "session.next.step.ended", properties: { sessionID: "ses_p", tokens: { input: 250_000 }, providerID: "anthropic", modelID: "claude-opus-4-8" } });
  w.engine.observeEvent({ type: "session.idle", properties: { sessionID: "ses_p" } });
  await settle(30);
  w.active.add("ses_p"); // something else is running when the text is ready
  await finish();
  assert.equal(w.generateCalls.length, 1);
  assert.equal(records(w)[0].state, "cancelled");
  assert.equal(w.engine.thread("ses_p").handoff, null);
});

test("starting a card by hand is not held to the writer's starting point", async () => {
  const w = standardWorld();
  w.engine = w.build();
  w.timelines.set("ses_p", [{ id: "msg_1", type: "assistant" }]);
  const finish = park(w);
  await press(w);
  await settle();
  moveOn(w, "msg_a");
  await finish();
  moveOn(w, "msg_b");
  await finish();
  w.timelines.get("ses_p").push({ id: "msg_2", type: "user" });
  const out = await w.engine.start(records(w)[0].id, { how: "clear", disposition: "send" });
  assert.equal(out.state, "committed");
});

// ---- the deadline ------------------------------------------------------------------

test("a read that never answers: after five minutes it has failed, and a new press works", async () => {
  const w = standardWorld();
  let answer;
  const stalled = new Promise((r) => (answer = r));
  w.beforeInbox = () => stalled;
  const first = await press(w);
  await deadline(w);
  assert.equal(records(w)[0].state, "failed");
  assert.equal(row(w).state, "failed");
  w.beforeInbox = null;
  const second = await press(w);
  await settle(30);
  assert.notEqual(second.id, first.id);
  assertHandedOff(w);
  answer();
  await settle(30);
  assert.equal(records(w)[0].state, "failed");
  assert.equal(w.created.length, 1);
  assert.equal(w.generateCalls.length, 1);
});

test("stuck while starting, before the first message: undone, and the late answer creates and sends nothing", async () => {
  const { w, answer } = await stuckCreating();
  await deadline(w);
  assert.equal(records(w)[0].state, "failed");
  assert.deepEqual(w.engine._state.fences, {});
  await prompt(w, "msg_a");
  await answer();
  assert.equal(records(w)[0].state, "failed");
  assert.deepEqual(w.posts.map((p) => p.id), ["msg_a"]);
  assert.deepEqual([...w.sessions.keys()], ["ses_p"]);
  assert.equal(w.windows[0].sid, "ses_p");
});

test("after the first message may have landed, the deadline only ends the pause; it is delivered once", async () => {
  const w = standardWorld();
  w.engine = w.build({ mintSessionId: () => "ses_new1" });
  w.failures.send.push({ land: true }); // accepted, the answer lost
  w.failReads.add("ses_new1");
  await press(w);
  await settle(30);
  assert.equal(row(w).paused, true);
  const before = w.published.length;
  await deadline(w);
  assert.equal(records(w)[0].state, "starting");
  assert.equal(row(w).state, "running");
  assert.equal(row(w).paused, false);
  assert.equal(w.published.length, before + 1, "the apps are told");
  w.failReads.clear();
  await w.runTimers();
  await settle(30);
  assertHandedOff(w);
});

test("the five minutes count from the first pause, through a wait for another turn", async () => {
  const w = standardWorld();
  const finish = park(w);
  const rec = await press(w);
  await settle();
  w.active.add("ses_p");
  await finish();
  w.clock += 6 * MINUTE;
  w.active.delete("ses_p");
  await turnEnd(w);
  assert.equal(w.generateCalls.length, 1);
  assert.deepEqual(row(w), { id: rec.id, state: "suggested", paused: false });
});

test("writing again after a wait does not restart the five minutes", async () => {
  const w = standardWorld();
  const finish = park(w);
  await press(w);
  await settle();
  w.active.add("ses_p");
  await finish();
  w.clock += 3 * MINUTE;
  w.active.delete("ses_p");
  await turnEnd(w); // writing again
  assert.equal(row(w).paused, true);
  w.clock += 3 * MINUTE; // six since the first pause
  for (const fn of w.pauseTimers.splice(0)) fn();
  await settle(30);
  assert.equal(records(w)[0].state, "failed");
});

// ---- restart ------------------------------------------------------------------

test("a restart during the writing resumes it once", async () => {
  const w = standardWorld();
  park(w);
  await press(w);
  await settle(30);
  w.generateText = FULL_BODY;
  await restart(w);
  assertHandedOff(w);
});

test("a second restart during the writing fails it visibly", async () => {
  const w = standardWorld();
  park(w);
  await press(w);
  await settle(30);
  await restart(w);
  assert.equal(records(w)[0].state, "generating");
  assert.equal(row(w).paused, true);
  await restart(w);
  assert.equal(records(w)[0].state, "failed");
  assert.equal(row(w).reason, "interrupted by a restart");
});

test("a turn that happened while the box was down leaves an outcome it can't know: no resume", async () => {
  const w = standardWorld();
  park(w);
  await press(w);
  await settle(30);
  w.timelines.set("ses_p", [{ id: "msg_new", type: "assistant" }]);
  await restart(w);
  assert.equal(records(w)[0].state, "failed");
  assert.equal(w.generateCalls.length, 1);
});

test("a restart during the writing while the chat is busy waits for that turn to end", async () => {
  const w = standardWorld();
  park(w);
  await press(w);
  await settle(30);
  w.active.add("ses_p");
  await restart(w);
  assert.equal(row(w).state, "waiting");
  w.generateText = FULL_BODY;
  w.active.delete("ses_p");
  w.engine.observeEvent({ type: "session.idle", properties: { sessionID: "ses_p" } }); // no busy was seen by this process
  await settle(30);
  assertHandedOff(w);
});

test("opencode not up yet after the restart: it asks again instead of failing", async () => {
  const w = standardWorld();
  park(w);
  await press(w);
  await settle(30);
  w.generateText = FULL_BODY;
  w.failReads.add("ses_p");
  await restart(w);
  assert.equal(row(w).state, "running");
  assert.equal(w.generateCalls.length, 1);
  w.failReads.delete("ses_p");
  await w.runTimers();
  await settle(30);
  assertHandedOff(w);
});

/** The box stops right after the written text is saved. */
async function stoppedWithText() {
  const w = standardWorld();
  let dead = false;
  w.engine = w.build({
    save: async (state) => {
      if (dead) throw new Crash("dead");
      w.disk.json = JSON.stringify(state);
      if (Object.values(state.records).some((r) => r.state === "ready")) {
        dead = true;
        throw new Crash("ready");
      }
    },
  });
  await press(w);
  await settle(30);
  assert.equal(w.created.length, 0);
  return w;
}

test("saved text is used after a restart when nothing happened since", async () => {
  const w = await stoppedWithText();
  await restart(w);
  assert.equal(w.generateCalls.length, 1);
  assertHandedOff(w);
});

test("saved text is not used after a restart once the chat has moved on", async () => {
  const w = await stoppedWithText();
  w.timelines.set("ses_p", [{ id: "msg_new", type: "assistant" }]);
  await restart(w);
  assert.equal(w.generateCalls.length, 2, "written again from the chat as it is now");
  assertHandedOff(w);
});

test("a press waiting on a turn whose end was missed after a restart becomes a suggestion", async () => {
  const w = standardWorld();
  w.active.add("ses_p");
  await press(w);
  await restart(w);
  assert.equal(row(w).state, "waiting");
  w.active.delete("ses_p");
  await w.engine.maintain();
  await w.engine.maintain();
  await settle(30);
  assert.equal(records(w)[0].state, "ready");
});

for (const at of ["fence", "create", "prepare", "send-attempt", "send", "attach", "link", "ownership", "committed"]) {
  test(`a crash at "${at}": after the restart the text is in one new session, sent once`, async () => {
    const w = standardWorld();
    w.crashAt = at;
    await press(w);
    await settle(30);
    w.crashAt = null;
    await restart(w);
    await w.runTimers();
    await settle(30);
    assertHandedOff(w);
    assert.equal(w.created.length, 1);
  });
}

// ---- an idle check opencode never answers -------------------------------------------

/** Longer than the 5 ms limit these engines give the inbox read. */
const pastTheLimit = async () => {
  await new Promise((r) => setTimeout(r, 50));
  await settle(30);
};
const never = new Promise(() => {});

test("after a collision, an idle check that never answers is given up, and the next turn end hands off", async () => {
  const w = standardWorld();
  w.engine = w.build({ inboxTimeoutMs: 5 });
  const finish = park(w);
  await press(w);
  await settle();
  moveOn(w, "msg_a");
  w.beforeInbox = () => (records(w)[0].internal.collided ? never : undefined);
  await finish();
  await pastTheLimit();
  w.beforeInbox = null;
  w.generateText = FULL_BODY;
  await turnEnd(w);
  assertHandedOff(w);
});

test("a stuck idle check for a press whose turn end was missed doesn't block later maintenance", async () => {
  const w = standardWorld();
  w.engine = w.build({ inboxTimeoutMs: 5 });
  w.active.add("ses_p");
  await press(w);
  w.active.delete("ses_p");
  w.beforeInbox = () => never;
  void w.engine.maintain();
  await pastTheLimit();
  w.beforeInbox = null;
  for (let i = 0; i < 2; i++) {
    void w.engine.maintain();
    await settle(30);
  }
  assert.equal(records(w)[0].state, "ready");
});

// ---- the deadline after a restart ---------------------------------------------------

const result = (w) => w.engine.admitSynthetic("ses_p", { id: "msg_r", text: "a result", delivery: "queue", resume: true });

/** A press whose text a message overtook: it waits for that turn, to write again. */
async function waitingAgain() {
  const w = standardWorld();
  const finish = park(w);
  await press(w);
  await settle();
  await prompt(w, "msg_a");
  w.active.add("ses_p");
  await finish();
  assert.equal(row(w).state, "waiting");
  w.generateText = FULL_BODY;
  return w;
}

test("after a restart, a press waiting for its second try still has its five minutes", async () => {
  const w = await waitingAgain();
  await restart(w);
  stall(w);
  w.active.delete("ses_p");
  await turnEnd(w);
  assert.equal(row(w).state, "running");
  await result(w);
  await deadline(w);
  assert.equal(records(w)[0].state, "failed");
  assert.equal(w.engine.isSwitching("ses_p"), false);
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_a", "msg_r"]);
  assert.deepEqual(w.engine._state.held, {});
});

test("after a restart, a press still waiting for a running turn is not ended early", async () => {
  const w = await waitingAgain();
  await restart(w);
  w.clock += MINUTE;
  for (const fn of w.pauseTimers.splice(0)) fn();
  await settle(30);
  assert.equal(row(w).state, "waiting");
  w.active.delete("ses_p");
  await turnEnd(w);
  assertHandedOff(w);
});

for (const [name, make, ended] of [
  ["during the writing", async () => {
    const w = standardWorld();
    park(w);
    await press(w);
    await settle(30);
    return w;
  }, "failed"],
  ["with the text written", () => stoppedWithText(), "ready"],
]) {
  test(`a restart ${name} and a first read that never answers: ended after five minutes, and a late answer changes nothing`, async () => {
    const w = await make();
    const answer = stall(w);
    await restart(w);
    await result(w);
    assert.deepEqual(w.acceptedIds("ses_p"), []);
    await deadline(w);
    assert.equal(records(w)[0].state, ended);
    assert.equal(row(w).state, ended === "ready" ? "suggested" : "failed");
    assert.deepEqual(w.acceptedIds("ses_p"), ["msg_r"]);
    assert.deepEqual(w.engine._state.held, {});
    const before = { disk: w.disk.json, published: w.published.length, generated: w.generateCalls.length };
    w.active.add("ses_p"); // the answer that finally comes says a turn is running
    await answer();
    w.active.delete("ses_p");
    await answer();
    assert.deepEqual({ disk: w.disk.json, published: w.published.length, generated: w.generateCalls.length }, before);
    assert.equal(w.created.length, 0);
  });
}

test("a restart after the opening message was accepted, still unconfirmed at the limit: it is finished, with one message", async () => {
  const w = standardWorld();
  w.crashAt = "send";
  await press(w);
  await settle(30);
  w.crashAt = null;
  w.failReads.add(records(w)[0].successorId);
  await restart(w);
  await deadline(w);
  assert.equal(records(w)[0].state, "starting");
  assert.equal(row(w).paused, false);
  w.failReads.clear();
  await w.runTimers();
  await settle(30);
  assertHandedOff(w);
  assert.equal(w.created.length, 1);
});

// ---- clear and delete ---------------------------------------------------------------

/** A fresh chat in the same window, as /clear does it. */
const clear = (w) =>
  w.engine.withoutHandoff("ses_p", {}, async () => {
    w.addSession("ses_fresh");
    w.windows[0].sid = "ses_fresh";
  });
const remove = (w) =>
  w.engine.withoutHandoff("ses_p", {}, async () => {
    w.sessions.delete("ses_p");
    w.windows.length = 0;
  });

for (const [name, op] of [["/clear", clear], ["delete", remove]]) {
  test(`${name} during the writing ends the handoff`, async () => {
    const w = standardWorld();
    const finish = park(w);
    await press(w);
    await settle();
    await op(w);
    await finish();
    assert.equal(records(w)[0].state, "cancelled");
    assert.equal(w.created.length, 0);
    assert.deepEqual(w.posts, []);
  });

  test(`${name} while the successor is being made undoes it before anything is sent`, async () => {
    const { w, answer } = await stuckCreating();
    await op(w);
    await answer();
    assert.equal(records(w)[0].state, "cancelled");
    assert.equal(w.windows[0]?.sid, name === "/clear" ? "ses_fresh" : undefined);
    assert.ok(![...w.sessions.keys()].some((id) => id.startsWith("ses_new")));
    assert.deepEqual(w.posts, []);
  });

  test(`${name} after the first message may have landed is refused and changes nothing`, async () => {
    const w = standardWorld();
    w.engine = w.build({ mintSessionId: () => "ses_new1" });
    w.failures.send.push({});
    w.failReads.add("ses_new1");
    await press(w);
    await settle(30);
    await assert.rejects(op(w), (e) => e.code === "busy" && /Try again/.test(e.message));
    assert.equal(records(w)[0].state, "starting");
    assert.equal(w.windows[0].sid, "ses_p");
    assert.ok(w.sessions.has("ses_p"));
  });
}

test("/clear after a restart, with the text written and the first read unanswered, ends the handoff", async () => {
  const w = await stoppedWithText();
  const answer = stall(w);
  await restart(w);
  await result(w);
  assert.deepEqual(w.acceptedIds("ses_p"), []);
  await clear(w);
  assert.equal(records(w)[0].state, "cancelled");
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_r"]);
  const before = { disk: w.disk.json, published: w.published.length, posts: w.posts.length };
  await answer();
  assert.deepEqual({ disk: w.disk.json, published: w.published.length, posts: w.posts.length }, before);
  assert.equal(w.created.length, 0);
});

test("a result held for the handoff reaches the chat before it is deleted, also when the delete fails", async () => {
  const w = standardWorld();
  const finish = park(w);
  await press(w);
  await settle();
  await w.engine.admitSynthetic("ses_p", { id: "msg_r", text: "a result", delivery: "queue", resume: true });
  await assert.rejects(w.engine.withoutHandoff("ses_p", {}, async () => { throw new Error("delete failed"); }), /delete failed/);
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_r"]);
  await finish();
  assert.equal(w.created.length, 0);
});

test("no handoff can be written while the clear is under way", async () => {
  const w = standardWorld();
  await w.engine.withoutHandoff("ses_p", {}, async () => {
    await assert.rejects(press(w), (e) => e.code === "busy");
  });
});

test("a window that no longer shows the named chat keeps its handoff", async () => {
  const w = standardWorld();
  const finish = park(w);
  await press(w);
  await settle();
  await w.engine.withoutHandoff("ses_p", { stillCurrent: async () => false }, async () => {});
  await finish();
  assertHandedOff(w);
});

test("clearing a chat with no handoff writes nothing", async () => {
  const w = standardWorld();
  await w.engine.withoutHandoff("ses_p", {}, async () => {});
  assert.equal(w.disk.json, null);
});

for (const at of ["fence", "create", "prepare"]) {
  test(`a crash at "${at}" and a turn while the box was down: the written text is not sent`, async () => {
    const w = standardWorld();
    w.crashAt = at;
    await press(w);
    await settle(30);
    w.crashAt = null;
    w.timelines.set("ses_p", [{ id: "msg_new", type: "assistant" }]);
    await restart(w);
    assert.equal(records(w)[0].state, "failed");
    assert.deepEqual(w.posts, []);
    assert.deepEqual([...w.sessions.keys()], ["ses_p"]);
    assert.deepEqual(w.engine._state.fences, {});
  });
}

test("a delete waits for held results that are still being posted, rather than refusing", async () => {
  const w = standardWorld();
  park(w);
  await press(w);
  await settle();
  await w.engine.admitSynthetic("ses_p", { id: "msg_r", text: "a result", delivery: "queue", resume: true });
  let land;
  w.failures.send.push({ land: true, park: new Promise((r) => (land = r)) });
  let deleted = false;
  const done = w.engine.withoutHandoff("ses_p", {}, async () => void (deleted = true));
  await settle(20);
  assert.equal(deleted, false);
  land();
  await done;
  assert.equal(deleted, true);
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_r"]);
});
