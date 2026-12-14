import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestsEngine } from "./engine.mjs";
import { registerRequestDelivery, createDeliveryBridge } from "./registration.mjs";
import { createRequestsRoute } from "./routes.mjs";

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

test("a delegate job that names a topic starts with it only when the calling chat's topic check accepts it; a refused topic starts nothing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-registration-"));
  const store = createRequestStore({ path: join(root, "state.sqlite") });
  const core = createRequestsEngine({ store });
  const started = [];
  const delegate = { startJobWithApproval: async (input) => (started.push(input), { ok: true, job: { id: "job1" } }) };
  const topicInChat = (sessionId, topicId) => (sessionId === "ses_chat" && topicId === "t_logo" ? { ok: true, topicId } : { ok: false, error: "That topic isn't in this chat." });
  const registration = registerRequestDelivery({ core, path: join(root, "state.sqlite"), oc: {}, delegate, topicInChat });
  const bare = registerRequestDelivery({ core: createRequestsEngine({ store }), path: join(root, "state2.sqlite"), oc: {}, delegate });
  t.after(async () => { registration.close(); bare.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  const body = { prompt: "Fix it", sessionID: "ses_chat", directory: "/p" };
  assert.equal((await registration.launch.delegate({ ...body, topic: "t_logo" })).ok, true);
  assert.equal(started[0].topicId, "t_logo");
  assert.deepEqual(await registration.launch.delegate({ ...body, topic: "t_theirs" }), { ok: false, error: "That topic isn't in this chat." });
  assert.deepEqual(await bare.launch.delegate({ ...body, topic: "t_logo" }), { ok: false, error: "Topics exist only in a project's chat with Manta." });
  assert.equal(started.length, 1, "a refusal starts nothing");
  assert.equal((await registration.launch.delegate(body)).ok, true);
  assert.equal("topicId" in started[1], false, "no topic named, none carried");
});
