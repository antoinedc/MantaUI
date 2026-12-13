import { test } from "node:test";
import assert from "node:assert/strict";
import { createBackgroundWiring } from "./wiring.mjs";

function wiring(over = {}) {
  const notified = [];
  const topicsEngine = {
    projectChatOf: async (sid) => (sid === "ses_chat" ? { slug: "proj-a", liveSessionId: sid } : null),
    topicOfScheduleJob: (id) => (id === "j1" ? "n_1" : null),
    topicOfJob: (id) => (id === "job9" ? "n_9" : null),
    topicOfMessage: (sid, mid) => (mid === "msg_known" ? "n_1" : null),
    live: { topic: (id) => ({ id, threadKey: id === "n_foreign" ? "other" : "thread-a" }), threadByKey: (k) => ({ project: k === "thread-a" ? "proj-a" : "proj-b" }), setRow: (r) => notified.push(["row", r]) },
  };
  const deps = createBackgroundWiring({
    store: {}, oc: {}, handoff: {}, promptDelivery: {}, classify: async () => "led",
    topics: () => over.topics === null ? null : (over.topics ?? topicsEngine),
    publish: () => {},
    fireNotify: async (a) => notified.push(["notify", a]),
  });
  return { deps, notified };
}

test("topic resolution: the schedule's own topic, a job's topic, a verified message topic; stale or foreign matches are none", async () => {
  const { deps } = wiring();
  const r = deps.topics.resolve;
  assert.deepEqual(await r({ sessionId: "ses_chat", schedule: { id: "j1" } }), { topicId: "n_1", project: "proj-a" });
  assert.deepEqual(await r({ sessionId: "ses_chat", synthetic: { metadata: { manta: { jobId: "job9" } } } }), { topicId: "n_9", project: "proj-a" });
  assert.deepEqual(await r({ sessionId: "ses_chat", messageId: "msg_known" }), { topicId: "n_1", project: "proj-a" });
  assert.deepEqual(await r({ sessionId: "ses_chat", messageId: "msg_unknown" }), { topicId: null, project: "proj-a" });
  assert.deepEqual(await r({ sessionId: "ses_other", schedule: { id: "j1" } }), { topicId: null, project: null }, "not a project chat: no topic, no project");
  const foreign = wiring({ topics: { projectChatOf: async () => ({ slug: "proj-a" }), topicOfScheduleJob: () => "n_foreign", live: { topic: () => ({ threadKey: "other" }), threadByKey: () => ({ project: "proj-b" }) } } });
  assert.deepEqual(await foreign.deps.topics.resolve({ sessionId: "s", schedule: { id: "x" } }), { topicId: null, project: "proj-a" }, "a topic of another project is a stale match");
  assert.equal(await wiring({ topics: null }).deps.topics.resolve({ sessionId: "ses_chat" }), null, "a box with no topics engine yet");
});

test("membership is written through the one assignment seam, with the background reason", () => {
  const { deps, notified } = wiring();
  deps.topics.assign({ sessionId: "ses_chat", messageId: "msg_1", topicId: "n_1" });
  assert.deepEqual(notified, [["row", { sessionId: "ses_chat", messageId: "msg_1", topicId: "n_1", reason: "background" }]]);
});

test("the failure notice is urgent, names the kind of input only, and never carries the body", async () => {
  const { deps, notified } = wiring();
  await deps.notifyFailure({ id: "r1", origin: "webhook", session_id: "ses_chat", orphan: 0, envelope: JSON.stringify({ text: "SECRET BODY https://x/y?token=1" }) });
  const [, args] = notified[0];
  assert.equal(args.urgent, true);
  assert.equal(args.sessionID, "ses_chat");
  assert.equal(args.tag, "background-r1");
  assert.doesNotMatch(JSON.stringify(args), /SECRET|token|https/);
  await deps.notifyFailure({ id: "r2", origin: "plugin", session_id: "ses_dead", orphan: 1 });
  assert.equal("sessionID" in notified[1][1], false, "an orphan has no conversation to open");
});

test("sessionAccess maps opencode's strict session read: found yes, missing no, anything else unknown", async () => {
  for (const [state, want] of [["found", "yes"], ["missing", "no"], ["unknown", "unknown"]]) {
    const d = createBackgroundWiring({ store: {}, oc: { readSession: async () => ({ state }) }, handoff: {}, promptDelivery: {}, classify: async () => "led", topics: () => null, publish() {}, fireNotify: async () => {} });
    assert.equal(await d.sessionAccess("s"), want);
  }
});
