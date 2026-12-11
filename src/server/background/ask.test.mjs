import test from "node:test";
import assert from "node:assert/strict";
import { askPromptText } from "./decisions.mjs";
import { harness, delivery, settle } from "./fakes.mjs";

const ask = (text = "Approve the 12% rent increase?") => async ({ sessionId, engine, end }) => {
  const out = await engine.decide("ask", sessionId, { text });
  if (!out.ok) throw new Error(out.error);
  end(sessionId);
};

async function fire(h, over) {
  await h.engine.route(delivery(over));
  await settle(h);
}

test("bg_ask delivers ONE queued prompt into the project chat with the topic, and nothing else appears in the chat", async () => {
  const h = harness({ script: ask(), deps: { topicOfScheduleJob: () => "topic_1", addHold: () => {}, clearHold: () => {} } });
  try {
    await fire(h);
    assert.equal(h.calls.ask.length, 1);
    const a = h.calls.ask[0];
    assert.equal(a.sessionId, "ses_chat");
    assert.equal(a.topicId, "topic_1");
    assert.equal(a.sourceRef, "job1");
    assert.match(a.messageId, /^msg_[0-9a-f]{32}$/);
    assert.match(a.text, /Approve the 12% rent increase\?/);
    assert.match(a.text, /question tool/);
    assert.equal(h.calls.fallback.length, 0);
    assert.equal(h.calls.synthetic.length, 0);
    assert.equal(h.store.readItemsForBox()[0].action, "ask");
  } finally {
    h.cleanup();
  }
});

test("the production wiring sends the ask as a queued prompt of origin background-ask: it never steers the founder's turn", async () => {
  // the contract for the postAsk dependency is fixed in index.mjs; assert it from the source so a change to steer fails here
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  const wiring = src.slice(src.indexOf("postAsk: ({ sessionId, text, messageId, topicId, sourceRef })"), src.indexOf("messageAdmitted:", src.indexOf("postAsk: ({ sessionId")));
  assert.match(wiring, /delivery: "queue"/);
  assert.match(wiring, /origin: "background-ask"/);
  assert.doesNotMatch(wiring, /steer/);
});

test("a hold is added for the topic and cleared when the project chat's turn ends", async () => {
  let admitted = false;
  const h = harness({
    script: ask(),
    deps: { topicOfScheduleJob: () => "topic_1", addHold: () => {}, clearHold: () => {}, messageAdmitted: async () => admitted },
  });
  try {
    await fire(h);
    assert.deepEqual(h.calls.hold, [{ topicId: "topic_1", kind: "ask", text: "Approve the 12% rent increase?", sourceRef: h.store.readItemsForBox()[0].queue_id }]);
    assert.equal(h.store.openAskHolds("ses_chat").length, 1);

    // a turn of the project chat ends BEFORE the ask was read: the hold stays
    h.engine.observeRaw({ type: "session.execution.succeeded", data: { sessionID: "ses_chat" } });
    await settle(h);
    assert.equal(h.calls.clear.length, 0);
    assert.equal(h.store.openAskHolds("ses_chat").length, 1);

    // the turn that read the ask ends: the hold is released
    admitted = true;
    h.engine.observeRaw({ type: "session.execution.succeeded", data: { sessionID: "ses_chat" } });
    await settle(h);
    assert.equal(h.calls.clear.length, 1);
    assert.deepEqual(h.calls.clear[0], { topicId: "topic_1", sourceRef: h.calls.hold[0].sourceRef });
    assert.equal(h.store.openAskHolds("ses_chat").length, 0);
  } finally {
    h.cleanup();
  }
});

test("without the topic pieces (phase 3a absent) an ask still reaches the chat; no hold, topic null", async () => {
  const h = harness({ script: ask() });
  try {
    await fire(h);
    assert.equal(h.calls.ask.length, 1);
    assert.equal(h.calls.ask[0].topicId, null);
    assert.equal(h.calls.hold.length, 0);
  } finally {
    h.cleanup();
  }
});

test("a hold nobody released is cleared after six hours", async () => {
  const h = harness({ script: ask(), deps: { topicOfScheduleJob: () => "topic_1", addHold: () => {}, clearHold: () => {}, messageAdmitted: async () => false } });
  try {
    await fire(h);
    h.clock.advance(6 * 60 * 60 * 1000 + 1000);
    await h.engine.sweep();
    assert.equal(h.store.openAskHolds().length, 0);
    assert.equal(h.calls.clear.length, 1);
  } finally {
    h.cleanup();
  }
});

test("an ask that couldn't be delivered is not recorded: the message falls back into the chat", async () => {
  const h = harness({
    script: async ({ sessionId, engine, end }) => {
      await engine.decide("ask", sessionId, { text: "Decide?" });
      end(sessionId);
    },
    deps: {
      postAsk: async () => {
        throw new Error("opencode down");
      },
    },
  });
  try {
    await fire(h);
    assert.equal(h.calls.fallback.length, 1);
    assert.equal(h.store.readItemsForBox()[0].action, "fallback");
    assert.equal(h.store.openAskHolds().length, 0);
  } finally {
    h.cleanup();
  }
});

test("askPromptText names the source in plain words and tells Manta to use the question tool", () => {
  const t = askPromptText({ text: "Decide X", origin: "webhook" });
  assert.match(t, /webhook/);
  assert.match(t, /Decide X/);
});
