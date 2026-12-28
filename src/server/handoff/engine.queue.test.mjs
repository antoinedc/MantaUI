// Messages sent while a handoff is under way wait on the box in the journal, then run once, in order: in the new session when
// the handoff succeeds, in the current one when it doesn't (spec 2026-12-28-queue-messages-during-handoff).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPromptDelivery } from "../promptDelivery.mjs";
import { FULL_BODY, settle, standardWorld } from "./testWorld.mjs";

const records = (w) => Object.values(w.engine._state.records).filter((r) => r.fromSessionId === "ses_p");
const send = (w, id, extra = {}) => w.engine.admitUserPrompt({ sessionId: "ses_p", text: `text ${id}`, messageID: id, ...extra });
const ids = (w, sid) => w.engine.heldItems(sid).map((i) => i.id);
const press = (w) => w.engine.create({ sessionId: "ses_p", trigger: "button", start: true });
const attachment = { remotePath: "/tmp/a.png", mime: "image/png" };

/** Restart the box; the resumed handoff takes msg_a and msg_b to the new session, after its own message. */
async function assertQueueFollowsRestart(w) {
  w.engine = w.build();
  await w.engine.recover();
  await settle(40);
  const [rec] = records(w);
  assert.equal(rec.state, "committed");
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_a", "msg_b"]);
}

/** A handoff parked inside the model call. */
async function writingWorld(over) {
  const w = standardWorld();
  const changed = [];
  w.engine = w.build({ onHeldChanged: (sid) => changed.push(sid), ...(over ? over(w) : {}) });
  let finish;
  const text = new Promise((r) => (finish = r));
  w.generateText = () => text;
  await press(w);
  await settle(20);
  assert.equal(records(w)[0].state, "generating");
  return { w, changed, finish: async (body = FULL_BODY) => (finish(body), await settle(40)) };
}

/** A handoff parked in the switch: the successor exists and its first message is being posted. */
async function switchingWorld(over) {
  const w = standardWorld();
  w.engine = w.build(over ? over(w) : {});
  let land;
  w.failures.send.push({ land: true, park: new Promise((r) => (land = r)) });
  await press(w);
  await settle(30);
  assert.equal(records(w)[0].state, "starting");
  return { w, finish: async () => (land(), await settle(40)) };
}

test("three messages sent while the text is written run once each in the new session, in order, after the handoff message", async () => {
  const { w, finish } = await writingWorld();
  const first = await send(w, "msg_a");
  assert.deepEqual(first, { deliveredTo: "ses_p", held: true, messageId: "msg_a" });
  await send(w, "msg_b", { attachments: [attachment] });
  await send(w, "msg_c");
  assert.deepEqual(w.acceptedIds("ses_p"), [], "nothing reaches the old session");
  assert.deepEqual(w.engine.heldItems("ses_p").map((i) => [i.id, i.text, i.delivery, i.attachmentCount]), [
    ["msg_a", "text msg_a", "steer", 0],
    ["msg_b", "text msg_b", "steer", 1],
    ["msg_c", "text msg_c", "steer", 0],
  ]);
  await finish();
  const [rec] = records(w);
  assert.equal(rec.state, "committed");
  assert.equal(w.generateCalls.length, 1, "written once");
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_a", "msg_b", "msg_c"]);
  assert.deepEqual(w.accepted(rec.successorId)[2].args.attachments, [attachment]);
  assert.equal(w.accepted(rec.successorId)[1].args.delivery, "steer", "a missing delivery is steer");
  assert.ok(!w.accepted(rec.successorId)[0].text.includes("text msg_"), "not folded into the handoff text");
  assert.deepEqual(w.acceptedIds("ses_p"), []);
  assert.deepEqual(w.engine.heldItems(rec.successorId), []);
});

test("a failed write gives the queue back to the current session, in order", async () => {
  const { w, finish } = await writingWorld();
  await send(w, "msg_a");
  await send(w, "msg_b");
  await finish("");
  assert.equal(records(w)[0].state, "failed");
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_a", "msg_b"]);
  assert.deepEqual(w.engine._state.held, {});
});

test("the five-minute limit gives the queue back to the current session, in order", async () => {
  const { w } = await writingWorld();
  await send(w, "msg_a");
  await send(w, "msg_b");
  w.clock += 6 * 60_000;
  for (const fn of w.pauseTimers.splice(0)) await fn();
  await settle(30);
  assert.equal(records(w)[0].state, "failed");
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_a", "msg_b"]);
});

test("a clear cancels the handoff and the queue reaches the current session before the clear runs", async () => {
  const { w } = await writingWorld();
  await send(w, "msg_a");
  await send(w, "msg_b");
  let atClear = null;
  await w.engine.withoutHandoff("ses_p", {}, async () => (atClear = w.acceptedIds("ses_p")));
  assert.equal(records(w)[0].state, "cancelled");
  assert.deepEqual(atClear, ["msg_a", "msg_b"]);
});

test("a restart while the text is written: the resumed handoff takes the queue to the new session", async () => {
  const { w } = await writingWorld();
  await send(w, "msg_a");
  await send(w, "msg_b");
  w.generateText = FULL_BODY;
  await assertQueueFollowsRestart(w);
  assert.deepEqual(w.acceptedIds("ses_p"), []);
});

test("a restart while the text is written, with a resume that fails: the queue reaches the current session", async () => {
  const { w } = await writingWorld();
  await send(w, "msg_a");
  w.generateText = "";
  w.engine = w.build();
  await w.engine.recover();
  await settle(40);
  assert.equal(records(w)[0].state, "failed");
  assert.deepEqual(w.acceptedIds("ses_p"), ["msg_a"]);
});

test("a restart while switching: the queue follows the resumed handoff to the new session", async () => {
  const { w } = await switchingWorld();
  await send(w, "msg_a");
  await send(w, "msg_b");
  await assertQueueFollowsRestart(w);
});

test("a message sent while switching waits, and runs after the handoff message", async () => {
  const { w, finish } = await switchingWorld();
  const out = await send(w, "msg_a");
  const [rec] = records(w);
  assert.deepEqual(out, { deliveredTo: rec.successorId, held: true, messageId: "msg_a" });
  await finish();
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_a"]);
});

test("a retry with the same id while it is queued answers the same and queues one message", async () => {
  const { w, finish } = await writingWorld();
  const first = await send(w, "msg_a");
  assert.deepEqual(await send(w, "msg_a"), first);
  assert.deepEqual(ids(w, "ses_p"), ["msg_a"]);
  await finish();
  assert.equal(w.posts.filter((p) => p.id === "msg_a").length, 1);
});

test("a retry after the queued message was delivered adds nothing", async () => {
  const { w, finish } = await writingWorld();
  await send(w, "msg_a");
  await finish();
  const [rec] = records(w);
  await send(w, "msg_a");
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_a"]);
});

test("a retry of a message that reached the old session just before the handoff is not sent again", async () => {
  const w = standardWorld();
  await send(w, "msg_a"); // its answer is lost
  let finish;
  w.generateText = () => new Promise((r) => (finish = r));
  await press(w);
  await settle(20);
  assert.deepEqual(await send(w, "msg_a"), { deliveredTo: "ses_p" });
  assert.deepEqual(ids(w, "ses_p"), []);
  finish(FULL_BODY);
  await settle(40);
  assert.equal(w.posts.filter((p) => p.id === "msg_a").length, 1);
});

test("× removes a queued row and gives it back; Wait and Send now only change its delivery", async () => {
  const { w, finish } = await writingWorld();
  await send(w, "msg_a");
  await send(w, "msg_b");
  assert.deepEqual(await w.engine.setHeldDelivery("msg_b", "queue"), { outcome: "changed" });
  assert.equal(w.engine.heldItems("ses_p")[1].delivery, "queue");
  assert.deepEqual(await w.engine.setHeldDelivery("msg_b", "steer"), { outcome: "changed" });
  assert.equal(w.engine.heldItems("ses_p")[1].delivery, "steer");
  assert.deepEqual(w.acceptedIds("ses_p"), [], "Send now never bypasses the handoff");
  const item = await w.engine.cancelHeld("msg_a");
  assert.equal(item.text, "text msg_a");
  assert.equal(await w.engine.cancelHeld("msg_zzz"), null);
  await finish();
  const [rec] = records(w);
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_b"]);
});

test("cancelling the only queued row during the writing leaves the handoff to finish", async () => {
  const { w, finish } = await writingWorld();
  await send(w, "msg_a");
  await w.engine.cancelHeld("msg_a");
  await finish();
  const [rec] = records(w);
  assert.equal(rec.state, "committed");
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId]);
});

test("every change to the queue is announced, for both sessions when it moves", async () => {
  const { w, changed, finish } = await writingWorld();
  await send(w, "msg_a");
  await send(w, "msg_b");
  assert.deepEqual(changed, ["ses_p", "ses_p"]);
  changed.length = 0;
  await w.engine.setHeldDelivery("msg_a", "queue");
  await w.engine.cancelHeld("msg_b");
  assert.deepEqual(changed, ["ses_p", "ses_p"]);
  changed.length = 0;
  await finish();
  const succ = records(w)[0].successorId;
  assert.ok(changed.includes("ses_p") && changed.includes(succ), String(changed));
});

test("a refused message stays listed, later ones go, and Send now retries it", async () => {
  const { w, finish } = await writingWorld();
  await send(w, "msg_a");
  await send(w, "msg_b");
  w.failures.send.push(null, { status: 400 }); // the handoff message lands, msg_a is refused
  await finish();
  const [rec] = records(w);
  const succ = rec.successorId;
  assert.deepEqual(w.acceptedIds(succ), [rec.messageId, "msg_b"]);
  assert.deepEqual(w.engine.heldItems(succ).map((i) => [i.id, i.delivery]), [["msg_a", "queue"]]);
  assert.equal(w.heldFailures.length, 0, "kept, not reported and dropped");
  assert.deepEqual(await send(w, "msg_a"), { deliveredTo: succ, held: true, messageId: "msg_a" });

  w.failures.send.push({ status: 400 });
  await assert.rejects(w.engine.setHeldDelivery("msg_a", "steer"), /400/);
  assert.deepEqual(ids(w, succ), ["msg_a"], "the row stays");
  await w.engine.admitUserPrompt({ sessionId: succ, text: "later", messageID: "msg_c" });
  assert.ok(w.acceptedIds(succ).includes("msg_c"), "it blocks nothing");

  assert.deepEqual(await w.engine.setHeldDelivery("msg_a", "steer"), { outcome: "changed" });
  assert.ok(w.acceptedIds(succ).includes("msg_a"));
  assert.deepEqual(ids(w, succ), []);
});

test("a refused message survives a restart", async () => {
  const { w, finish } = await writingWorld();
  await send(w, "msg_a");
  w.failures.send.push(null, { status: 400 });
  await finish();
  const succ = records(w)[0].successorId;
  w.engine = w.build();
  await w.engine.recover();
  await settle(20);
  assert.deepEqual(ids(w, succ), ["msg_a"]);
});

test("a schedule firing while the text is written waits: it neither drains the queue nor restarts the handoff", async () => {
  const { w, finish } = await writingWorld();
  await send(w, "msg_a");
  const delivery = createPromptDelivery({
    sendPrompt: (args) => w.engine.admitOwnedPrompt(args),
    isSwitching: (sid) => w.engine.isSwitching(sid),
    resolveTarget: (sid) => w.engine.resolveAdmissionTarget(sid),
    getSessionTelemetry: () => ({ running: false }),
    warn: () => {},
  });
  await delivery.deliver({ sessionId: "ses_p", text: "scheduled", origin: "schedule" });
  await settle(10);
  assert.deepEqual(w.acceptedIds("ses_p"), []);
  assert.equal(w.engine.heldItems("ses_p").length, 2);
  await finish();
  const [rec] = records(w);
  assert.equal(rec.state, "committed");
  assert.equal(w.generateCalls.length, 1);
  assert.equal(w.accepted(rec.successorId)[2].text, "scheduled");
});

test("held results are not listed", async () => {
  const { w, finish } = await writingWorld();
  await w.engine.admitSynthetic("ses_p", { id: "msg_r", text: "result" });
  assert.deepEqual(w.engine.heldItems("ses_p"), []);
  await finish();
});

test("a spoken note and its message wait together, note first", async () => {
  const { w, finish } = await writingWorld();
  await w.engine.admitOwnedSynthetic("ses_p", { id: "msg_note", text: "spoken", resume: false });
  await send(w, "msg_a");
  await finish();
  const [rec] = records(w);
  assert.deepEqual(w.acceptedIds(rec.successorId), [rec.messageId, "msg_note", "msg_a"]);
});

test("a slash command is refused while a handoff is under way; a background run is not until the switch", async () => {
  const { w, finish } = await writingWorld();
  assert.throws(() => w.engine.guardCommand("ses_p"), { message: "A handoff is starting — try again in a moment." });
  assert.deepEqual(w.engine.guardCommand("ses_p", { background: true }), { target: "ses_p" });
  await finish();
  const s = await switchingWorld();
  assert.throws(() => s.w.engine.guardCommand("ses_p", { background: true }), /try again/);
  await s.finish();
});

test("resuming a paused box does not drain a queue whose handoff is still being written", async () => {
  const { w, finish } = await writingWorld();
  await send(w, "msg_a");
  w.engine.setPaused(true);
  w.engine.setPaused(false);
  await settle(20);
  assert.deepEqual(w.acceptedIds("ses_p"), []);
  await finish();
});

test("a refused message follows the conversation through a later handoff", async () => {
  const { w, finish } = await writingWorld();
  await send(w, "msg_a");
  w.failures.send.push(null, { status: 400 });
  await finish();
  const succ = records(w)[0].successorId;
  w.generateText = FULL_BODY;
  await w.engine.create({ sessionId: succ, trigger: "button", start: true });
  await settle(40);
  const next = w.engine.successorOf(succ);
  assert.ok(next, "handed off again");
  assert.deepEqual(ids(w, next), ["msg_a"]);
  assert.deepEqual(ids(w, succ), []);
});
