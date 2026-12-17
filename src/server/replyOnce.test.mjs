// Answering an opencode question form twice is one answer (send-responsiveness spec §4.2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createReplyOnce, REPLY_MEMORY_MS } from "./replyOnce.mjs";

const input = (answers = [["a"]], over = {}) => ({ requestId: "frm_1", sessionId: "ses_1", answers, ...over });

function rig() {
  const calls = [];
  const clock = { now: 0 };
  const hold = { gate: null, fail: null };
  const reply = async (i) => {
    calls.push(i);
    if (hold.gate) await hold.gate;
    if (hold.fail) throw hold.fail;
  };
  return { calls, clock, hold, once: createReplyOnce(reply, { now: () => clock.now }) };
}

test("the same answer to the same form again is the same success, and reaches opencode once", async () => {
  const r = rig();
  await r.once(input());
  await r.once(input()); // a retry after a lost response: would have been "no pending question"
  assert.equal(r.calls.length, 1);
});

test("a repeat that arrives while the first is still out waits for it, and opencode hears one reply", async () => {
  const r = rig();
  let release;
  r.hold.gate = new Promise((res) => (release = res));
  const a = r.once(input());
  const b = r.once(input());
  release();
  await Promise.all([a, b]);
  assert.equal(r.calls.length, 1);
});

test("a different answer to the same form, or the same answer to another form, goes through", async () => {
  const r = rig();
  await r.once(input([["a"]]));
  await r.once(input([["b"]]));
  await r.once(input([["a"]], { requestId: "frm_2" }));
  assert.equal(r.calls.length, 3);
});

test("a reply that failed is not remembered: the retry reaches opencode", async () => {
  const r = rig();
  r.hold.fail = new Error("socket hang up");
  await assert.rejects(r.once(input()), /socket hang up/);
  r.hold.fail = null;
  await r.once(input());
  assert.equal(r.calls.length, 2);
});

test("a made reply is forgotten after its time", async () => {
  const r = rig();
  await r.once(input());
  r.clock.now = REPLY_MEMORY_MS + 1;
  await r.once(input());
  assert.equal(r.calls.length, 2);
});

test("an input without a form id is passed straight through", async () => {
  const r = rig();
  await r.once({ answers: [["a"]] });
  await r.once({ answers: [["a"]] });
  assert.equal(r.calls.length, 2);
});
