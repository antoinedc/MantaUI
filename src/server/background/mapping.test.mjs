import test from "node:test";
import assert from "node:assert/strict";
import { mapTimeline } from "../../shared/opencodeV2.mjs";

const synth = (metadata, text = "") => ({ id: "msg_1", type: "synthetic", text, time: { created: 5 }, metadata });

test("a live-card synthetic maps to an assistant message with a live-card part carrying only the card id", () => {
  const [m] = mapTimeline([synth({ source: "manta", manta: { kind: "live-card", cardId: "lc_j", topicId: "t1" } }, "Check-in on x: y")], { sessionID: "ses_a" });
  assert.equal(m.info.role, "assistant");
  assert.deepEqual(m.info.time, { created: 5, completed: 5 }, "completed is stamped: a note is finished, not a turn running");
  assert.deepEqual(m.parts, [{ id: "msg_1:card", messageID: "msg_1", sessionID: "ses_a", type: "live-card", cardId: "lc_j" }]);
});

test("a topic-note synthetic maps to a topic-note part with its text, topic (or null) and source", () => {
  const [a] = mapTimeline([synth({ source: "manta", manta: { kind: "topic-note", topicId: "t1", source: "Webhook" } }, "Rent went up")], { sessionID: "ses_a" });
  assert.deepEqual(a.parts[0], { id: "msg_1:note", messageID: "msg_1", sessionID: "ses_a", type: "topic-note", topicId: "t1", text: "Rent went up", source: "Webhook" });
  const [b] = mapTimeline([synth({ source: "manta", manta: { kind: "topic-note", source: "Plugin" } }, "Done")], { sessionID: "ses_a" });
  assert.equal(b.parts[0].topicId, null);
});

test("other manta synthetics, a card with no id and an empty note are dropped; a subagent result is still mapped as before", () => {
  assert.deepEqual(mapTimeline([synth({ source: "manta", manta: { kind: "live-card" } })], { sessionID: "s" }), []);
  assert.deepEqual(mapTimeline([synth({ source: "manta", manta: { kind: "topic-note" } }, "")], { sessionID: "s" }), []);
  assert.deepEqual(mapTimeline([synth({ source: "manta", manta: { kind: "topic-outcome", topicId: "t" } })], { sessionID: "s" }), [], "3a maps its own kind in its own change");
  const [r] = mapTimeline([synth({ source: "subagent", childID: "ses_c", state: "completed" }, "<subagent sessionID=\"ses_c\" state=\"completed\">\nok\n</subagent>")], { sessionID: "s" });
  assert.equal(r.parts[0].type, "background-result");
});
