import { test } from "node:test";
import assert from "node:assert/strict";
import { mapTimeline } from "../../shared/opencodeV2.mjs";

test("mapTimeline: a topic's outcome card (a manta synthetic) becomes a finished background assistant message (it never stretches the previous turn's span) with one topic-outcome part carrying the topic id only", () => {
  const card = (id, manta) => ({ id, type: "synthetic", time: { created: 5 }, text: "Topic done: Fix", description: "Fix", metadata: { source: "manta", manta } });
  const msgs = mapTimeline(
    [{ id: "msg_u", type: "user", time: { created: 1 }, text: "go" }, card("msg_card", { kind: "topic-outcome", topicId: "top_1" }), card("msg_other", { kind: "something-else" }), card("msg_bad", { kind: "topic-outcome" })],
    { sessionID: "ses_p" },
  );
  assert.deepEqual(msgs.map((m) => m.info.id), ["msg_u", "msg_card"], "an unknown kind and a card with no topic are dropped");
  assert.deepEqual(msgs[1], {
    info: { id: "msg_card", sessionID: "ses_p", role: "assistant", time: { created: 5, completed: 5 }, background: true },
    parts: [{ id: "msg_card:topic", messageID: "msg_card", sessionID: "ses_p", type: "topic-outcome", topicId: "top_1" }],
  });
});
