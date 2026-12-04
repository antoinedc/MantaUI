import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestsEngine } from "./engine.mjs";
import { registerRequestDelivery } from "./registration.mjs";
import { createRequestsRoute } from "./routes.mjs";
import { createServer } from "node:http";
import { createRequestNotifications } from "./notifications.mjs";

test("enrollment opt-out durably cancels queued completion before any read or flush, including reenrollment", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-opt-out-")), path = join(root, "state.sqlite");
  let store = createRequestStore({ path, now: () => 1 });
  let core = createRequestsEngine({ store, classifySession: async () => "led", registry: { get: async (slug) => ({ slug }) } });
  let registration = registerRequestDelivery({ core, path, oc: {}, delegate: {} });
  t.after(async () => { registration.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  const projectSlug = "pilot-1234567890";
  await core.enroll({ sessionId: "lead", projectSlug, enabled: true, mutationId: "on" }); await core.idle();
  store.reserveHuman({ sessionId: "lead", messageId: "h", text: "Build", createdAt: 1 }); store.delivered({ sessionId: "lead", messageId: "h", origin: "user" });
  const [i] = store.classify({ sessionId: "lead", messageId: "h", intents: [{ kind: "new", title: "Build", span: { start: 0, end: 5, quote: "Build" } }] });
  const request = { projectSlug, requestId: i.requestId };
  const facts = { request, requestRevision: 1, targetId: "fixture", verificationEvidenceId: "verified", checkedAt: 1, enabled: true, verified: true, notifyPolicy: { enabled: true, sourceVerified: true, requestRevision: 1, targetId: "fixture", condition: "verified" } };
  let sends = 0;
  let notifications = createRequestNotifications({ journal: registration.delivery.journal, current: () => facts, send: async () => { sends++; return { state: "accepted" }; } });
  const pending = notifications.commit(facts); assert.equal(pending.state, "pending");
  await core.enroll({ sessionId: "lead", projectSlug, enabled: false, mutationId: "off" });
  await core.enroll({ sessionId: "lead", projectSlug, enabled: true, mutationId: "again" }); await core.idle();
  registration.close(); core.stop(); store.close();
  store = createRequestStore({ path, now: () => 1 }); core = createRequestsEngine({ store }); registration = registerRequestDelivery({ core, path, oc: {}, delegate: {} });
  notifications = createRequestNotifications({ journal: registration.delivery.journal, current: () => facts, send: async () => { sends++; return { state: "accepted" }; } });
  await notifications.flush();
  assert.equal(notifications.read(facts).state, "suppressed");
  assert.equal(notifications.read(facts).eventId, pending.eventId);
  assert.equal(sends, 0);
});

test("additive delivery registration keeps sibling artifacts and routes fixed fixture prepare through the core router", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-registration-"));
  const store = createRequestStore({ path: join(root, "state.sqlite") });
  const core = createRequestsEngine({ store });
  let artifactCalls = 0;
  const artifacts = { viewerCapabilities: () => ({ supported: true, reason: null }), handle: async () => { artifactCalls++; return true; } };
  core.registerAdapters({ artifacts });
  const registration = registerRequestDelivery({ core, path: join(root, "state.sqlite"), fixtureRoot: join(root, "runner"), projectsRoot: join(root, "projects"), registerProject: async () => ({ slug: "pilot-1234567890" }), oc: {}, delegate: {} });
  t.after(async () => { registration.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal(core.adapter("artifacts"), artifacts);
  assert.equal(core.capabilities().features.delivery, true);
  const route = createRequestsRoute({ service: core, readJsonBody: async () => ({}), respondJson: (res, status, body) => { res.writeHead(status); res.end(JSON.stringify(body)); } });
  const server = createServer((req, res) => route(req, res, new URL(req.url, "http://local")));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/requests/fixture/prepare`, { method: "POST", body: "{}" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).environment, "test");
  assert.equal(artifactCalls, 0);
  await route({ method: "GET" }, {}, new URL("http://local/api/requests/artifact/content"));
  assert.equal(artifactCalls, 1);
});

test("boot finishes a classification-to-consent split write without regenerating the accepted intent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-consent-recovery-"));
  const path = join(root, "state.sqlite"), store = createRequestStore({ path, now: () => 1 });
  const core = createRequestsEngine({ store });
  const options = { core, path, fixtureRoot: join(root, "runner"), projectsRoot: join(root, "projects"), registerProject: async () => ({ slug: "pilot-1234567890" }), oc: {}, delegate: { loadRecordsStrict: async () => [] }, verifyConsent: async () => true };
  let registration = registerRequestDelivery(options);
  t.after(async () => { registration.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  const target = await registration.fixture.prepare();
  store.enroll({ sessionId: "lead", projectSlug: target.projectSlug, enabled: true });
  const text = "Build on the named fixture and tell me when it works";
  store.reserveHuman({ sessionId: "lead", messageId: "human", text, createdAt: 1 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  const source = { sessionId: "lead", userMessageId: "human", text, createdAt: 1 };
  const proposals = [{ kind: "new", span: { start: 0, end: text.length, quote: text }, title: "Sort seeded table", notify: { condition: "verified", targetId: target.targetId, span: { start: 0, end: text.length, quote: text } } }];
  await core.adapter("delivery").beforeClassification({ source, proposals });
  const intents = store.classify({ sessionId: "lead", messageId: "human", targetIds: [target.targetId], intents: proposals });
  // Isolated crash after core commit, before delivery/consent acknowledgement.
  registration.close(); registration = registerRequestDelivery(options);
  await assert.doesNotReject(registration.reconnect(), "a newly bound target with no build must project as working");
  const request = { projectSlug: target.projectSlug, requestId: intents[0].requestId };
  assert.equal(registration.projection.project(request).delivery.notifyPolicy.sourceVerified, true);
  assert.equal(registration.delivery.journal.get("target-request", target.targetId).request.requestId, request.requestId);
  await registration.reconnect();
  assert.equal(store.readList({ projectSlug: target.projectSlug }).requests.length, 1);
});

test("registered B consumes only the core's current accepted consent and refuses foreign targets, sources or clarification spans without another model", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-canonical-consent-"));
  const path = join(root, "state.sqlite"), store = createRequestStore({ path, now: () => 1 });
  // No model is supplied: a second independent call cannot silently succeed.
  const core = createRequestsEngine({ store });
  const registration = registerRequestDelivery({ core, path, fixtureRoot: join(root, "runner"), projectsRoot: join(root, "projects"), registerProject: async () => ({ slug: "pilot-1234567890" }), oc: {}, delegate: { loadRecordsStrict: async () => [] } });
  t.after(async () => { registration.close(); core.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  const target = await registration.fixture.prepare();
  store.enroll({ sessionId: "lead", projectSlug: target.projectSlug, enabled: true });
  const text = "Build on the named fixture and tell me when it works";
  const span = { start: 0, end: text.length, quote: text };
  store.reserveHuman({ sessionId: "lead", messageId: "human", text, createdAt: 1 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  const intents = store.classify({ sessionId: "lead", messageId: "human", targetIds: [target.targetId], intents: [{ kind: "new", title: "Sort seeded table", span, notify: { condition: "verified", targetId: target.targetId, span } }] });
  const request = { projectSlug: target.projectSlug, requestId: intents[0].requestId };
  const input = { request, requestRevision: 1, targetId: target.targetId, sourceSpan: { userMessageId: "human", ...span } };
  await assert.doesNotReject(registration.projection.setNotifyPolicy(input));
  for (const foreign of [{ targetId: "target_foreign" }, { sourceSpan: { ...input.sourceSpan, quote: "Build", end: 5 } }, { clarificationSpan: input.sourceSpan }]) {
    await assert.rejects(registration.projection.setNotifyPolicy({ ...input, ...foreign }), { code: "invalid_input" });
  }
  const revised = "Revise only the seeded mockup";
  store.reserveHuman({ sessionId: "lead", messageId: "revision", text: revised, createdAt: 2 });
  store.delivered({ sessionId: "lead", messageId: "revision", origin: "user" });
  store.classify({ sessionId: "lead", messageId: "revision", intents: [{ kind: "revise", requestId: request.requestId, title: "Revised table", span: { start: 0, end: revised.length, quote: revised } }] });
  await assert.rejects(registration.projection.setNotifyPolicy({ ...input, requestRevision: 2 }), { code: "invalid_input" });
});
