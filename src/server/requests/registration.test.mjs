import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestsEngine } from "./engine.mjs";
import { currentRequestLaunch } from "./delivery.mjs";
import { registerRequestDelivery, createDeliveryBridge } from "./registration.mjs";
import { createRequestsRoute } from "./routes.mjs";
import { DatabaseSync } from "node:sqlite";
import { makeLive, job } from "../topics/liveKit.mjs";
import { sourceMessageOfChild } from "../topics/requestFacts.mjs";

test("delivery registration keeps the sibling artifacts adapter, advertises work tracking only, and has no fixture or target surface", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-registration-"));
  const store = createRequestStore({ path: join(root, "state.sqlite") });
  const core = createRequestsEngine({ store });
  let artifactCalls = 0;
  const artifacts = { viewerCapabilities: () => ({ supported: true, reason: null }), handle: async () => { artifactCalls++; return true; } };
  core.registerAdapters({ artifacts });
  const registration = registerRequestDelivery({ core, path: join(root, "state.sqlite"), oc: {}, delegate: {} });
  t.after(async () => { registration.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal(core.adapter("artifacts"), artifacts, "registering delivery never replaces artifacts");
  assert.deepEqual(core.capabilities().features, { answers: true, delivery: false, work: true });
  assert.deepEqual(Object.keys(core.adapter("delivery")).sort(), ["reconnect", "report", "supported"], "a report and a repair pass; no target, fixture or notification surface");
  const route = createRequestsRoute({ service: core, readJsonBody: async () => ({}), respondJson: () => {} });
  // The old fixture operator route is gone: it falls through to the artifacts handler like any other unknown request path.
  await route({ method: "POST" }, {}, new URL("http://local/api/requests/fixture/prepare"));
  assert.equal(artifactCalls, 1);
});

test("a launch is never held while tracking is still starting: the bridge starts the work untracked", async () => {
  const bridge = createDeliveryBridge(() => null);
  const seen = [];
  const result = await bridge.dispatch({ tool: "delegate", input: { prompt: "Do it", requestId: "req_1", source: { userMessageId: "m", start: 0, end: 1, quote: "D" } }, launch: async (input) => { seen.push(input); return { ok: true }; } });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, [{ prompt: "Do it" }], "the tracking fields are dropped, nothing else is");
  assert.throws(() => bridge.report({}), { code: "unavailable" });
});

/** A chat that hasn't been moved out of its project. */
const agents = { delegateScopeRefusal: async () => null };

/** A request store and engine in a scratch folder, and a delegate that records the input each job is started with. */
async function delegateHarness() {
  const root = await mkdtemp(join(tmpdir(), "request-registration-"));
  const store = createRequestStore({ path: join(root, "state.sqlite") });
  const core = createRequestsEngine({ store });
  const started = [];
  const delegate = { startJobWithApproval: async (input) => (started.push(input), { ok: true, job: { id: "job1" } }) };
  return { root, store, core, started, delegate };
}

test("a delegate job that names a topic starts with it only when the calling chat's topic check accepts it; a refused topic starts nothing", async (t) => {
  const { root, store, core, started, delegate } = await delegateHarness();
  const topicInChat = (sessionId, topicId) => (sessionId === "ses_chat" && topicId === "t_logo" ? { ok: true, topicId } : { ok: false, error: "That topic isn't in this chat." });
  const registration = registerRequestDelivery({ core, path: join(root, "state.sqlite"), oc: {}, delegate, agents, topicInChat });
  const bare = registerRequestDelivery({ core: createRequestsEngine({ store }), path: join(root, "state2.sqlite"), oc: {}, delegate, agents });
  t.after(async () => { registration.close(); bare.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  const body = { prompt: "Fix it", sessionID: "ses_chat", directory: "/p" };
  assert.equal((await registration.launch.delegate({ ...body, topic: "t_logo" })).ok, true);
  assert.equal(started[0].topicId, "t_logo");
  assert.deepEqual(await registration.launch.delegate({ ...body, topic: "t_theirs" }), { ok: false, error: "That topic isn't in this chat." });
  assert.deepEqual(await bare.launch.delegate({ ...body, topic: "t_logo" }), { ok: false, error: "Topics exist only in a project's chat with Manta." });
  assert.equal(started.length, 1, "a refusal starts nothing");
  assert.equal((await registration.launch.delegate(body)).ok, true);
  assert.equal("topicId" in started[1], false, "no topic named, none carried");
  assert.equal("itemRef" in started[1], false, "no item named, none carried");
  assert.equal((await registration.launch.delegate({ ...body, item: " #5 " })).ok, true);
  assert.deepEqual(started[2].itemRef, { item: "#5", project: null }, "the item the job is for; its project is the one the job runs in");
});

test("a delegate call from a chat moved out of its project starts nothing", async (t) => {
  const { root, store, core, started, delegate } = await delegateHarness();
  const moved = { delegateScopeRefusal: async (sessionID) => (sessionID === "ses_moved" ? "moved out" : null) };
  const registration = registerRequestDelivery({ core, path: join(root, "state.sqlite"), oc: {}, delegate, agents: moved });
  t.after(async () => { registration.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  assert.deepEqual(await registration.launch.delegate({ prompt: "Fix it", sessionID: "ses_moved", directory: "/other" }), { ok: false, error: "moved out" });
  assert.equal(started.length, 0);
});

test("a delegate job's `base` reaches the launch trimmed; an absent or blank one is not carried (the default branch applies)", async (t) => {
  const { root, store, core, started, delegate } = await delegateHarness();
  const registration = registerRequestDelivery({ core, path: join(root, "state.sqlite"), oc: {}, delegate, agents });
  t.after(async () => { registration.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  const body = { prompt: "Fix it", sessionID: "ses_chat", directory: "/p" };
  await registration.launch.delegate({ ...body, base: " job-earlier " });
  await registration.launch.delegate({ ...body, base: "  " });
  await registration.launch.delegate(body);
  assert.equal(started[0].base, "job-earlier");
  assert.equal("base" in started[1], false);
  assert.equal("base" in started[2], false);
  await registration.launch.delegate({ ...body, effort: "high" });
  assert.equal(started[3].effort, "high", "the asked-for effort reaches the launch too");
});

/** Two overlapping human messages in a tracked chat: a delegate call made while answering the first, after the second had arrived. */
async function overlappingMessages(t) {
  const root = await mkdtemp(join(tmpdir(), "request-registration-"));
  const path = join(root, "state.sqlite");
  const store = createRequestStore({ path, now: () => 10 });
  const core = createRequestsEngine({ store });
  store.enroll({ sessionId: "ses_chat", projectSlug: "pilot-1234567890", enabled: true });
  for (const [messageId, text] of [["m_human_1", "Fix the logo"], ["m_human_2", "What's the weather"]]) {
    store.reserveHuman({ sessionId: "ses_chat", messageId, text, createdAt: 10 });
    store.delivered({ sessionId: "ses_chat", messageId, origin: "user" });
  }
  const args = { prompt: "Fix it" };
  const messages = [{ info: { id: "m_reply_1", role: "assistant", parentID: "m_human_1" }, parts: [{ type: "tool", tool: "delegate", callID: "call_1", state: { status: "running", input: args, time: { start: 11 } } }] }];
  const started = [];
  const delegate = { startJobWithApproval: async (input) => { currentRequestLaunch().beginLaunch(); started.push(input); return { ok: true, job: { id: "job1" } }; } };
  const registration = registerRequestDelivery({ core, path, oc: { listMessages: async () => messages }, delegate, agents });
  t.after(async () => { registration.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  const dispatch = () => registration.dispatch("delegate", { ...args, sessionID: "ses_chat", messageID: "m_reply_1", callID: "call_1", directory: "/p" });
  return { path, started, dispatch };
}

test("a tracked delegate job carries the user message its own turn answers, so a newer human message in the chat cannot take the job", async (t) => {
  const { started, dispatch } = await overlappingMessages(t);
  const result = await dispatch();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(started.length, 1);
  assert.equal(started[0].turnMessageId, "m_human_1");
});

test("a tracked delegate job joins the topic of the message its own turn answers, though a newer human message is the newest delivered one", async (t) => {
  const { path, dispatch } = await overlappingMessages(t);
  assert.equal((await dispatch()).ok, true);
  const db = new DatabaseSync(path, { readOnly: true });
  const child = db.prepare("SELECT child_session_id FROM operation").get().child_session_id;
  db.close();
  const w = makeLive({ jobs: [job("j1", { childSessionID: child, turnMessageId: "m_human_1" })], sourceMessages: { [child]: sourceMessageOfChild(child, { path }) } });
  t.after(() => w.close());
  // topics are retired, so none is made for the launch: the job joins the topic the answered message is already in
  w.topic("t_first", { messages: ["m_human_1"] });
  w.topic("t_second", { messages: ["m_human_2"] });
  await w.engine.floorSweep();
  assert.equal(w.engine.topicOfJob("j1"), "t_first");
});

test("delegate and delegate_send pass the ask and sub-line to the run", async (t) => {
  const { root, store, core, started, delegate } = await delegateHarness();
  const sent = [];
  delegate.continueJob = async (id, input) => (sent.push({ id, input }), { ok: true, job: { id: "job2" } });
  const registration = registerRequestDelivery({ core, path: join(root, "state.sqlite"), oc: {}, delegate, agents });
  t.after(async () => { registration.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  await registration.launch.delegate({ prompt: "Fix it", sessionID: "ses_chat", directory: "/p", ask: "ask_1", now: "Looking" });
  assert.deepEqual(started[0].askRef, { ask: "ask_1", now: "Looking" });
  await registration.launch.delegate_send({ id: "job1", prompt: "Again", sessionID: "ses_chat", now: "Fixing" });
  assert.deepEqual(sent[0].input.askRef, { ask: undefined, now: "Fixing" });
  // a full box keeps the round in line, where a machine can take it, instead of refusing it
  assert.equal(sent[0].input.queueIfFull, true);
  assert.deepEqual([started[0].onBox, sent[0].input.onBox], [undefined, undefined]);
  // the lead keeps a job on the box, or brings one back, with either tool
  await registration.launch.delegate({ prompt: "Fix it here", sessionID: "ses_chat", directory: "/p", onBox: true });
  await registration.launch.delegate_send({ id: "job1", prompt: "Here now", sessionID: "ses_chat", onBox: true });
  assert.deepEqual([started[1].onBox, sent[1].input.onBox], [true, true]);
});
