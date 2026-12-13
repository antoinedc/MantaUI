import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorld } from "./testWorld.mjs";

const SID = "ses_a";
const body = (id = "msg_job1", text = "result") => ({ id, text, description: "d", metadata: { manta: { jobId: "job1" } }, delivery: "queue", resume: true });

// A sender-owned admission, built from the world's own send path so the transcript and faults are the same ones the drain uses.
const admitSynthetic = (w) => async (b) => {
  w.sends.push({ kind: "synthetic", sessionId: SID, messageID: b.id, text: b.text });
  const fault = w.sendFault?.({}, w.sends.length);
  if (fault === "throw") throw new Error("network");
  if (fault && fault.status) throw Object.assign(new Error("refused"), { status: fault.status });
  if (fault === "hold") return { deliveredTo: SID, held: true };
  if (fault === "lost") {
    w.transcript.set(SID, new Map([...(w.transcript.get(SID) ?? []), [b.id, { kind: "synthetic", text: b.text }]]));
    throw new Error("lost");
  }
  if (fault === "swallow") return { deliveredTo: SID };
  w.transcript.set(SID, new Map([...(w.transcript.get(SID) ?? []), [b.id, { kind: "synthetic", text: b.text }]]));
  return { deliveredTo: SID };
};

test("a job result is a receipt BEFORE it is sent and posted when read back; the sender's id is kept", async () => {
  const w = createWorld();
  let seenBeforeSend = null;
  const res = await w.engine.postJobResult(SID, body(), async (b) => {
    seenBeforeSend = w.store.byUkey("job|msg_job1");
    return admitSynthetic(w)(b);
  });
  assert.equal(res.deliveredTo, SID);
  assert.equal(seenBeforeSend.state, "sending", "durable before the send");
  assert.equal(seenBeforeSend.maybe_sent, 1);
  const row = w.store.byUkey("job|msg_job1");
  assert.equal(row.state, "posted");
  assert.equal(row.message_id, "msg_job1");
  assert.equal(row.origin, "job");
});

test("the sender retries under the same id: a confirmed one is not sent again, an uncertain one is reconciled", async () => {
  const w = createWorld();
  w.sendFault = (_r, n) => (n === 1 ? "lost" : undefined);
  const send = admitSynthetic(w);
  await assert.rejects(() => w.engine.postJobResult(SID, body(), send), /lost/);
  assert.equal(w.store.byUkey("job|msg_job1").state, "sending");
  const again = await w.engine.postJobResult(SID, body(), send); // the delegate's retry
  assert.equal(again.duplicate, true);
  assert.equal(w.sends.length, 1, "found by id: no second send");
  assert.equal(w.store.byUkey("job|msg_job1").state, "posted");
  const third = await w.engine.postJobResult(SID, body(), send);
  assert.equal(third.duplicate, true);
  assert.equal(w.sends.length, 1);
});

test("a send that says fine but left nothing is an uncertain failure for the owner to retry", async () => {
  const w = createWorld();
  w.sendFault = (_r, n) => (n === 1 ? "swallow" : undefined);
  const send = admitSynthetic(w);
  await assert.rejects(() => w.engine.postJobResult(SID, body(), send), (e) => e.uncertain === true);
  await w.engine.postJobResult(SID, body(), send);
  assert.equal(w.sends.length, 2);
  assert.equal(w.store.byUkey("job|msg_job1").state, "posted");
});

test("held behind a handoff: the owner is told it was taken (the hold delivers it), the receipt waits for evidence", async () => {
  const w = createWorld();
  w.sendFault = () => "hold";
  const res = await w.engine.postJobResult(SID, body(), admitSynthetic(w));
  assert.equal(res.held, true);
  const row = w.store.byUkey("job|msg_job1");
  assert.equal(row.state, "sending");
  assert.equal(row.reason, "busy");
  // the hold released the message: the sweep finds it and settles
  w.sendFault = null;
  w.transcript.set(SID, new Map([["msg_job1", { kind: "synthetic", text: "result" }]]));
  w.advance(10 * 60_000);
  await w.engine.sweep();
  assert.equal(w.store.byUkey("job|msg_job1").state, "posted");
});

test("a result whose conversation is not led keeps its existing path and leaves no receipt", async () => {
  const w = createWorld();
  w.kinds.set(SID, "not-led");
  let sent = 0;
  await w.engine.postJobResult(SID, body(), async () => {
    sent++;
    return { deliveredTo: SID };
  });
  assert.equal(sent, 1);
  assert.equal(w.store.stats(0).receipts, 0);
});

test("after the hour a mirrored result shows failed and the owner is fenced from re-sending it", async () => {
  const w = createWorld();
  w.sendFault = () => "throw";
  const send = admitSynthetic(w);
  await assert.rejects(() => w.engine.postJobResult(SID, body(), send));
  w.readFault = () => "unknown";
  w.advance(61 * 60_000);
  await w.engine.sweep();
  assert.equal(w.store.byUkey("job|msg_job1").state, "failed");
  w.sendFault = null;
  await assert.rejects(() => w.engine.postJobResult(SID, body(), send), (e) => e.terminalFailure === true);
  assert.equal(w.sends.length, 1, "never re-sent after a terminal failure");
  assert.deepEqual(w.notices, [w.store.byUkey("job|msg_job1").id]);
});

test("a store that cannot record refuses the send: nothing is acknowledged before durable ownership", async () => {
  const w = createWorld();
  w.store.close();
  let sent = 0;
  await assert.rejects(
    () => w.engine.postTrackerQuestion({ sessionId: SID, messageID: "msg_q", text: "q", sourceRef: "i1" }, async () => (sent++, { deliveredTo: SID })),
    (e) => e.code === "UNAVAILABLE",
  );
  assert.equal(sent, 0);
});

test("a tracker question keeps its minted id, and the same id re-resolved to a successor is the same receipt", async () => {
  const w = createWorld();
  const send = async (a) => {
    w.sends.push({ kind: "prompt", sessionId: SID, messageID: a.messageID, text: a.text });
    w.transcript.set(SID, new Map([...(w.transcript.get(SID) ?? []), [a.messageID, { kind: "user", text: a.text }]]));
    return { deliveredTo: SID };
  };
  const args = { sessionId: SID, messageID: "msg_q1", text: "what next?", sourceRef: "item1" };
  await w.engine.postTrackerQuestion(args, send);
  w.link(SID, "ses_next");
  const again = await w.engine.postTrackerQuestion({ ...args, sessionId: "ses_next" }, send);
  assert.equal(again.duplicate, true);
  assert.equal(w.sends.length, 1);
  assert.equal(w.store.stats(0).receipts, 1);
});
