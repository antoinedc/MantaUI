// A handoff the agent asked for (its text comes with the call) or auto mode decided, met by a message before it starts.
// Design and brief: docs/reviews/2026-12-26-fix-design-planned-handoff-collision.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPromptDelivery } from "../promptDelivery.mjs";
import { FULL_BODY, settle, standardWorld } from "./testWorld.mjs";

const MINUTE = 60_000;
const FRESH = FULL_BODY.replaceAll("something about", "fresh");
const THIN = "## Goal\nthin";
const records = (w) => Object.values(w.engine._state.records).filter((r) => r.fromSessionId === "ses_p");
const row = (w) => w.engine.thread("ses_p").handoff;
const plan = (w, body = FULL_BODY) => w.engine.create({ sessionId: "ses_p", trigger: "agent", action: "handoff", body });
const press = (w) => w.engine.create({ sessionId: "ses_p", trigger: "button", action: "suggest", start: true });
const posts = (w, id) => w.posts.filter((p) => p.id === id).map((p) => p.target);
const ran = (w, text) => w.posts.filter((p) => p.text === text).map((p) => p.target);

/**
 * The box's own wiring (index.mjs): one event reaches prompt delivery FIRST, the handoff engine second; a message for a busy
 * chat waits in prompt delivery until the idle event. A message opencode accepts makes the chat active.
 */
function box(opts) {
  const w = standardWorld(opts);
  w.generateText = FRESH;
  const delivery = createPromptDelivery({
    sendPrompt: async (args) => {
      const out = await w.engine.admitPrompt(args);
      w.active.add("ses_p");
      return out;
    },
    resolveTarget: (sid) => w.engine.resolveAdmissionTarget(sid),
    isSwitching: (sid) => w.engine.isSwitching(sid),
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => ({ unref() {} }), clearInterval() {} },
  });
  const emit = (type, properties = {}) => {
    const evt = { type, properties: { sessionID: "ses_p", ...properties } };
    delivery.observeEvent(evt);
    w.engine.observeEvent(evt);
  };
  w.peer = (text) => delivery.deliver({ sessionId: "ses_p", text, origin: "peer", mayRefuse: true });
  /** Sent straight to opencode, as the apps do: it waits in opencode's own queue until its turn starts. */
  w.say = async (text) => {
    await w.engine.admitPrompt({ sessionId: "ses_p", text, messageID: `msg_${text}` });
    w.inbox.set("ses_p", [{ id: `msg_${text}` }]);
  };
  w.turnStarts = () => {
    w.inbox.delete("ses_p");
    w.active.add("ses_p");
    emit("session.status", { status: { type: "busy" } });
  };
  w.turnEnds = async ({ ctx = 220_000, failed = false } = {}) => {
    emit("session.next.step.ended", { tokens: { input: ctx, cache: { read: 0, write: 0 } }, providerID: "anthropic", modelID: "claude-opus-4-8" });
    if (failed) emit("session.error", { error: { name: "MessageAbortedError" } });
    w.active.delete("ses_p");
    emit("session.idle");
    await settle(40);
  };
  return w;
}

/** The agent asked for a handoff in a turn, and another chat's message came in before that turn ended. */
async function overtaken(opts) {
  const w = box(opts);
  w.turnStarts();
  await plan(w);
  assert.equal((await w.peer("from another chat")).queued, true);
  await w.turnEnds();
  assert.deepEqual(ran(w, "from another chat"), ["ses_p"], "never delayed");
  assert.equal(w.created.length, 0);
  return w;
}

/** Every writing is parked until `finish()`. */
function park(w) {
  const waiting = [];
  w.generateText = () => new Promise((r) => waiting.push(r));
  return async () => {
    assert.ok(waiting.length > 0, "something is being written");
    waiting.shift()(FRESH);
    await settle(40);
  };
}

async function restart(w) {
  w.engine = w.build();
  await w.engine.recover();
  await settle(40);
}

/** One handoff went out, with text written after the message. */
function assertHandedOff(w, { text = /fresh/ } = {}) {
  const done = records(w).filter((r) => r.state === "committed");
  assert.equal(done.length, 1);
  assert.deepEqual(w.acceptedIds(done[0].successorId), [done[0].messageId]);
  assert.deepEqual(posts(w, done[0].messageId), [done[0].successorId], "sent once");
  assert.match(w.accepted(done[0].successorId)[0].text, text);
  assert.equal(w.created.length, 1);
}
/** Nothing is left on screen, to start later, or to hold a task's completion back. */
function assertWithdrawn(w) {
  assert.equal(row(w), null);
  assert.equal(w.engine.hasPendingSend("ses_p"), false);
  assert.ok(records(w).every((r) => r.state === "cancelled"), records(w).map((r) => r.state).join());
}

// ---- what works today and must stay ------------------------------------------------------------

test("with nothing in the way, the agent's own text is used and nothing is written again", async () => {
  const w = box();
  w.turnStarts();
  await plan(w);
  await w.turnEnds();
  assertHandedOff(w, { text: /something about/ });
  assert.equal(w.generateCalls.length, 0);
});

// ---- the reported case --------------------------------------------------------------------------

test("a message from another chat that waited for the turn to end runs first, then the handoff starts with fresh text", async () => {
  const w = await overtaken();
  assert.equal(row(w)?.state, "waiting");
  assert.equal(w.generateCalls.length, 0, "waiting costs nothing");
  w.turnStarts();
  await w.turnEnds();
  assertHandedOff(w);
  assert.equal(w.generateCalls.length, 1);
  assert.equal(row(w), null);
  assert.deepEqual(ran(w, "from another chat"), ["ses_p"], "once");
});

test("several waiting messages all run first, and the text is written once", async () => {
  const w = box();
  w.turnStarts();
  await plan(w);
  for (const m of ["one", "two", "three"]) await w.peer(m);
  await w.turnEnds();
  for (let i = 0; i < 3; i++) {
    assert.equal(w.created.length, 0);
    w.turnStarts();
    await w.turnEnds();
  }
  assertHandedOff(w);
  assert.equal(w.generateCalls.length, 1);
  assert.deepEqual(["one", "two", "three"].map((m) => ran(w, m)), [["ses_p"], ["ses_p"], ["ses_p"]]);
});

test("the turn it waits for may last longer than the five minutes a handoff may pause the composer", async () => {
  const w = await overtaken();
  w.turnStarts();
  w.clock += 40 * MINUTE;
  for (const fn of w.pauseTimers.splice(0)) fn();
  await settle(40);
  assert.equal(row(w)?.state, "waiting");
  await w.turnEnds();
  assertHandedOff(w);
});

// ---- the same cause, other ways in ---------------------------------------------------------------

test("the person's own message, waiting in opencode's queue when the turn ends: same", async () => {
  const w = box();
  w.turnStarts();
  await plan(w);
  await w.say("mine");
  await w.turnEnds();
  assert.equal(w.created.length, 0);
  assert.equal(row(w)?.state, "waiting");
  w.turnStarts();
  await w.turnEnds();
  assertHandedOff(w);
  assert.equal(w.generateCalls.length, 1);
  assert.deepEqual(posts(w, "msg_mine"), ["ses_p"]);
});

test("a message the turn itself still answered after the agent wrote its text: fresh text at once, no further turn needed", async () => {
  const w = box();
  w.turnStarts();
  await plan(w);
  await w.say("mine");
  w.inbox.delete("ses_p"); // taken into the running turn
  await w.turnEnds();
  assertHandedOff(w);
  assert.equal(w.generateCalls.length, 1);
});

test("an agent's handoff without a full text, with a message waiting: it waits too, instead of showing a failure", async () => {
  const w = box();
  w.turnStarts();
  await plan(w, THIN);
  await w.peer("from another chat");
  await w.turnEnds();
  assert.equal(row(w)?.state, "waiting");
  w.turnStarts();
  await w.turnEnds();
  assertHandedOff(w);
  assert.equal(w.generateCalls.length, 1);
});

test("an automatic handoff overtaken by a message leaves no row; the next turn over budget starts a new one", async () => {
  const w = box();
  const finish = park(w);
  w.turnStarts();
  await w.turnEnds({ ctx: 250_000 });
  assert.equal(row(w).state, "running");
  await w.say("mine");
  await finish();
  assertWithdrawn(w);
  assert.equal(w.generateCalls.length, 1);
  w.turnStarts();
  await w.turnEnds({ ctx: 250_000 });
  await finish();
  assertHandedOff(w);
});

// ---- bounds ----------------------------------------------------------------------------------------

test("overtaken again while the fresh text is written: withdrawn, with one text paid for and none on later turns", async () => {
  const w = await overtaken();
  const finish = park(w);
  w.turnStarts();
  await w.turnEnds();
  assert.equal(row(w)?.state, "running");
  await w.say("mine");
  await finish();
  assertWithdrawn(w);
  for (let i = 0; i < 3; i++) {
    w.turnStarts();
    await w.turnEnds();
  }
  assert.equal(w.generateCalls.length, 1);
  assert.equal(w.created.length, 0);
});

test("the turn it waits for fails or is stopped: withdrawn, nothing is written", async () => {
  const w = await overtaken();
  w.turnStarts();
  await w.turnEnds({ failed: true });
  assertWithdrawn(w);
  assert.equal(w.generateCalls.length, 0);
});

test("the agent asks again while one waits: the newer text is used, once, and nothing is written", async () => {
  const w = await overtaken();
  w.turnStarts();
  await plan(w, FULL_BODY.replaceAll("something about", "newer"));
  await w.turnEnds();
  assertHandedOff(w, { text: /newer/ });
  assert.equal(w.generateCalls.length, 0);
  assert.deepEqual(records(w).map((r) => r.state).sort(), ["cancelled", "committed"]);
});

test("pressing Hand off while one waits makes it the person's: overtaken again, it stays as a suggestion", async () => {
  const w = await overtaken();
  w.turnStarts();
  await press(w);
  assert.equal(records(w).length, 1);
  const finish = park(w);
  await w.turnEnds();
  await w.say("mine");
  await finish();
  assert.equal(row(w)?.state, "suggested");
});

test("auto mode switched off while it waits: withdrawn", async () => {
  const w = await overtaken();
  assert.equal(row(w)?.state, "waiting");
  await w.engine.setMode("ses_p", "off");
  w.turnStarts();
  await w.turnEnds();
  assertWithdrawn(w);
  assert.equal(w.generateCalls.length, 0);
});

test("a background task's completion stays deferred while its handoff waits", async () => {
  const w = box();
  w.engine = w.build({ runningJobOwner: async () => "manta" });
  w.turnStarts();
  await plan(w);
  await w.peer("from another chat");
  await w.turnEnds();
  assert.equal(w.engine.hasPendingSend("ses_p"), true);
  assert.deepEqual(w.cleared, []);
  w.turnStarts();
  await w.turnEnds();
  assertHandedOff(w);
});

// ---- restarts -------------------------------------------------------------------------------------

test("a restart while it waits for a running turn: it still starts when that turn ends, once", async () => {
  const w = await overtaken();
  w.turnStarts();
  await restart(w);
  assert.equal(row(w)?.state, "waiting");
  assert.equal(w.generateCalls.length, 0);
  await w.turnEnds();
  assertHandedOff(w);
  assert.equal(w.generateCalls.length, 1);
});

test("asked for in a turn that began before the box restarted: it starts when that turn ends", async () => {
  const w = box();
  w.turnStarts();
  await restart(w);
  await plan(w);
  await w.turnEnds();
  assertHandedOff(w, { text: /something about/ });
});

test("a restart after the turn it waited for ended unseen: withdrawn, nothing is written", async () => {
  const w = await overtaken();
  w.active.delete("ses_p");
  await restart(w);
  assertWithdrawn(w);
  assert.equal(w.generateCalls.length, 0);
});

test("a restart while the agent's second text is being written: written again once, sent once", async () => {
  const w = await overtaken();
  park(w); // the first writing of the second text never answers: the process dies with it
  w.turnStarts();
  await w.turnEnds();
  assert.equal(row(w)?.state, "running");
  w.generateText = FRESH;
  await restart(w);
  assertHandedOff(w);
  assert.equal(w.generateCalls.length, 2);
});

test("a turn end never heard: two maintenance passes withdraw the waiting handoff", async () => {
  const w = await overtaken();
  w.active.delete("ses_p");
  await w.engine.maintain();
  assert.equal(row(w)?.state, "waiting");
  await w.engine.maintain();
  assertWithdrawn(w);
  assert.equal(w.generateCalls.length, 0);
});

test("a message still being posted when the turn ends counts as busy: nothing is written only to be thrown away", async () => {
  const w = box();
  w.turnStarts();
  await plan(w, THIN);
  let land;
  const posting = w.engine.admitPrompt({ sessionId: "ses_p", text: "mine", messageID: "msg_mine", park: new Promise((r) => (land = r)) });
  await settle();
  await w.turnEnds();
  assert.equal(w.generateCalls.length, 0);
  assert.equal(row(w)?.state, "waiting");
  land();
  await posting;
});

test("while it is about to write again, the row never reads as a suggestion", async () => {
  const w = box();
  const rows = [];
  w.engine = w.build({ publish: () => rows.push(row(w)?.state) });
  w.turnStarts();
  await plan(w);
  await w.peer("from another chat");
  await w.turnEnds();
  assert.equal(row(w)?.state, "waiting");
  assert.ok(!rows.includes("suggested"), rows.join());
});

/** The agent's second text is written, and the process dies before the start: what the next one finds on disk. */
async function diedBeforeStart() {
  const w = await overtaken();
  let disk = null;
  w.engine = w.build({
    save: async (state) => {
      w.disk.json = JSON.stringify(state);
      if (!disk && Object.values(state.records).some((r) => r.state === "ready" && r.internal.writing)) disk = JSON.stringify(state);
    },
  });
  await w.engine.recover();
  w.turnStarts();
  await w.turnEnds();
  assert.ok(disk, "the written text was saved before the start");
  // back to that moment: nothing was created or sent yet
  w.sessions.delete(w.created.pop().id);
  w.addWindow("proj", 3, "work", "ses_p");
  w.windows.splice(0, w.windows.length - 1);
  w.posts.length = 0;
  w.disk.json = disk;
  return w;
}

for (const [name, arrange] of [
  ["its five minutes have passed", (w) => (w.clock += 6 * MINUTE)],
  ["another turn is running", (w) => w.active.add("ses_p")],
]) {
  test(`a restart between the agent's second text and its start, when ${name}: withdrawn, no suggestion`, async () => {
    const w = await diedBeforeStart();
    arrange(w);
    await restart(w);
    assertWithdrawn(w);
    assert.equal(w.created.length, 0);
    assert.equal(w.generateCalls.length, 1);
  });
}

test("a turn ran unseen while a restart interrupted the writing: withdrawn, not a failure", async () => {
  const w = await overtaken();
  park(w);
  w.turnStarts();
  await w.turnEnds();
  w.timelines.set("ses_p", [{ id: "msg_unseen", type: "user" }]);
  w.active.delete("ses_p");
  await restart(w);
  assertWithdrawn(w);
  assert.equal(w.generateCalls.length, 1);
});
