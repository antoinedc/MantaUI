import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestDelivery } from "./delivery.mjs";
import { createFixtureController } from "./fixture.mjs";
import { git } from "./snapshots.mjs";
import { fixtureHtml } from "../../../scripts/request-pilot/fixture.mjs";
import { createDeliveryProjection } from "./projection.mjs";
import { createRequestsEngine } from "./engine.mjs";
import { registerRequestDelivery } from "./registration.mjs";
import { registerRequestArtifacts } from "./artifactsIntegration.mjs";
import { createDeliverables } from "./deliverables.mjs";
import { createAuthEngine } from "../auth.mjs";
import { createDeviceRegistry } from "../devices.mjs";
import { createServer } from "node:http";
import { JSDOM } from "jsdom";

test("operator entry rejects no terminal/confirmation; actual activation and independent verifier prove the test target", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "request-fixture-"));
  const store = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), snapshotRoot: join(root, "snapshots") });
  let clock = Date.now(), expireChecks = false;
  const controller = createFixtureController({ store, delivery, root: join(root, "runner"), projectsRoot: join(root, "projects"), registerProject: async () => ({ slug: "pilot-1234567890" }), now: () => clock, checkpoint: (stage) => { if (stage === "verification-output" && expireChecks) { expireChecks = false; clock += 60001; } } });
  let descriptor, stopped = false;
  t.after(async () => {
    if (!stopped && descriptor && delivery.journal.get("server", descriptor.targetId)) await controller.stop(descriptor.targetId);
    delivery.close(); store.close(); await rm(root, { recursive: true, force: true });
  });
  descriptor = await controller.prepare();
  assert.equal(await controller.beforeReview({ operation: { request: { projectSlug: descriptor.projectSlug, requestId: "another-request" }, requestRevision: 1 }, revision: null }), null, "fault barrier is inert for any request the operator didn't bind");
  store.enroll({ sessionId: "lead", projectSlug: descriptor.projectSlug, enabled: true });
  const quote = "Sort both ways and accept seeded checks; tell me when it works on this fixture";
  store.reserveHuman({ sessionId: "lead", messageId: "human", text: quote, createdAt: 10 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  const [intent] = store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: quote.length, quote }, title: "Sort seeded table" }] });
  const request = { projectSlug: descriptor.projectSlug, requestId: intent.requestId };
  const source = { userMessageId: "human", start: 0, end: quote.length, quote };
  await controller.bind({ targetId: descriptor.targetId, request });
  const dev = store.reserveOperation({ sessionId: "lead", messageId: "dev", callId: "dev", agent: "dev", stage: "develop", source });
  await writeFile(join(descriptor.directory, "index.html"), fixtureHtml());
  await git(descriptor.directory, ["add", "."]);
  await git(descriptor.directory, ["-c", "user.name=Dev fixture", "-c", "user.email=dev@example.invalid", "commit", "-qm", "Sort both ways"]);
  const snapshot = await delivery.snapshots.capture({ directory: descriptor.directory, key: "dev" });
  const revision = store.recordEvidence({ request, requestRevision: 1, attemptId: dev.attemptId, sourceKey: "revision-dev", kind: "revision", summary: "Committed output", observedAt: 10, payload: { ...snapshot, repo: { projectSlug: descriptor.projectSlug, canonicalIdAtCapture: "synthetic" } } });
  await assert.rejects(controller.build({ targetId: descriptor.targetId, request, revisionEvidenceId: revision.id }), /approved/i);
  const reviewer = store.reserveOperation({ sessionId: "lead", messageId: "review", callId: "review", agent: "reviewer", stage: "review", source, inputEvidenceIds: [revision.id] });
  store.recordEvidence({ request, requestRevision: 1, attemptId: reviewer.attemptId, sourceKey: "review", kind: "review", summary: "Fixture independent review", observedAt: 10, payload: { revisionEvidenceId: revision.id, reviewedTreeShaBefore: snapshot.treeSha, reviewedTreeShaAfter: snapshot.treeSha, verdict: "approved", findingEvidenceIds: [], resolvedFindingEvidenceIds: [] } });
  const build = await controller.build({ targetId: descriptor.targetId, request, revisionEvidenceId: revision.id });
  await assert.rejects(controller.run({ targetId: descriptor.targetId, terminal: { isTTY: false } }), /interactive terminal/i);
  await assert.rejects(controller.run({ targetId: descriptor.targetId, terminal: { isTTY: true, question: async () => "no" } }), /confirm/i);
  const result = await controller.run({ targetId: descriptor.targetId, terminal: { isTTY: true, question: async (prompt) => { assert.match(prompt, /Ask revision 1/); return build.buildId; } } });
  assert.equal(result.deployment.payload.environment, "test");
  assert.equal(result.verification.payload.result, "passed");
  assert.deepEqual(result.verification.payload.observations.map((o) => o.criterionId), ["sort-asc", "sort-desc", "reload-default"]);
  assert.equal(result.verification.payload.targetGeneration, 1);
  // Reopen/retry uses the runner journal, not another activation/generation.
  const replay = await controller.run({ targetId: descriptor.targetId, terminal: { isTTY: true, question: async () => { throw new Error("must not ask again"); } } });
  assert.equal(replay.deployment.id, result.deployment.id);
  assert.equal(replay.verification.payload.targetGeneration, 1);
  // Isolated restart window: the operator died after the runner wrote its
  // receipt. Neither a stale process lease nor lost controller ack may redeploy.
  const activation = delivery.journal.rows("activation")[0];
  delivery.journal.put("activation", activation.key, { ...activation, state: "unknown" });
  delivery.journal.put("lease", descriptor.targetId, { targetId: descriptor.targetId, pid: process.pid, token: "live-owner", expiresAt: Date.now() + 60000 });
  await assert.rejects(controller.run({ targetId: descriptor.targetId, terminal: { isTTY: true, question: async () => { throw new Error("must not ask"); } } }), /lease/i);
  delivery.journal.put("lease", descriptor.targetId, { targetId: descriptor.targetId, pid: 2147483647, token: "dead-owner", expiresAt: 0 });
  assert.equal((await controller.reconcile())[0].state, "reconciled", "the server boot recovery needs no new human confirmation");
  const recovered = await controller.run({ targetId: descriptor.targetId, terminal: { isTTY: true, question: async () => { throw new Error("must not confirm or activate again"); } } });
  assert.equal(recovered.deployment.payload.deployed.targetGeneration, 1);
  assert.equal(recovered.deployment.id, result.deployment.id);
  const projection = createDeliveryProjection({ store, journal: delivery.journal, verifyConsent: async () => true, send: async () => ({ state: "accepted" }), freshness: (id) => controller.freshness(id) });
  await projection.setNotifyPolicy({ request, requestRevision: 1, targetId: descriptor.targetId, sourceSpan: source });
  const projected = projection.project(request);
  assert.equal(projected.delivery.phase, "verified");
  assert.equal(projected.notify.state, "pending");
  const eventId = projected.notify.eventId;
  assert.equal(projection.project(request).notify.eventId, eventId);
  await projection.notifications.flush();
  assert.equal(projection.project(request).notify.state, "accepted");
  assert.equal((await controller.readTarget({ request, requestRevision: 1, targetId: descriptor.targetId })).bytes.toString(), fixtureHtml());
  // The actual production composition, not a fixture-only renderer: active
  // target tickets share the artifact viewer's private device authority.
  const core = createRequestsEngine({ store });
  const registered = registerRequestDelivery({ core, path: join(root, "state.sqlite"), fixtureRoot: join(root, "runner"), projectsRoot: join(root, "projects"), oc: {}, delegate: {} });
  const token = "ab".repeat(16);
  const authEngine = createAuthEngine({ auth: { box_id: "cd".repeat(16), box_token: token }, devices: createDeviceRegistry({ load: () => null, save: async () => {} }), saveAuth: async () => {} });
  const artifacts = registerRequestArtifacts({ service: core, oc: {}, authEngine, getBaseUrl: () => "https://box.example", getProject: async (slug) => ({ slug }), store: createDeliverables({ root: join(root, "artifacts") }) });
  const server = createServer(async (req, res) => {
    if (await artifacts.beforeAuth(req, res, new URL(req.url, "http://local"))) return;
    if (await artifacts.proxyRpc(req, res, decodeURIComponent(req.url.slice(5)), {})) return;
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); artifacts.dispose(); registered.close(); core.stop(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const rpc = async (channel, input) => {
    const res = await fetch(`${base}/rpc/${channel}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ args: [input] }) });
    assert.equal(res.status, 200); const answer = await res.json(); if (answer.error) throw new Error(JSON.stringify(answer)); return answer.result;
  };
  const query = { request, requestRevision: 1, targetId: descriptor.targetId };
  const view = await rpc("requests:target-view", query);
  assert.ok(view.viewer?.url, "registered active fixture must issue a private ticket");
  const viewPath = new URL(view.viewer.url).pathname;
  const response = await fetch(base + viewPath);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.ok(!response.headers.get("content-security-policy").includes("allow-same-origin"));
  assert.ok(response.headers.get("content-security-policy").includes("connect-src 'none'"));
  const html = await response.text(); assert.equal(html, fixtureHtml());
  const dom = new JSDOM(html, { runScripts: "dangerously" });
  try {
    const order = () => [...dom.window.document.querySelectorAll("tbody tr")].map((r) => r.dataset.rowId);
    const button = dom.window.document.querySelector("th button");
    button.click(); assert.deepEqual(order(), ["alpha-5", "alpha-10", "beta-30"]);
    button.click(); assert.deepEqual(order(), ["beta-30", "alpha-10", "alpha-5"]);
  } finally { dom.window.close(); }
  if (process.env.FLEET_VIEW_BROWSER === "1") {
    const { chromium } = await import("@playwright/test");
    const browser = await chromium.launch({ args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.goto(base + viewPath);
      const order = () => page.locator("tbody tr").evaluateAll((rows) => rows.map((r) => r.dataset.rowId));
      const button = page.getByRole("button", { name: "Total" });
      await button.click(); assert.deepEqual(await order(), ["alpha-5", "alpha-10", "beta-30"]);
      await button.click(); assert.deepEqual(await order(), ["beta-30", "alpha-10", "alpha-5"]);
      await page.reload(); assert.deepEqual(await order(), ["alpha-10", "beta-30", "alpha-5"]);
      await mkdir("out/fleet-blockers", { recursive: true });
      await page.screenshot({ path: "out/fleet-blockers/private-target.png" });
    } finally { await browser.close(); }
  }
  assert.equal((await rpc("requests:viewer-status", { request, viewId: view.viewer.viewId })).state, "served");
  const pair = authEngine.pair(), phone = authEngine.claim({ pairing_code: pair.pairing_code, name: "synthetic phone" });
  const statusOtherDevice = await fetch(`${base}/rpc/requests:viewer-status`, { method: "POST", headers: { authorization: `Bearer ${phone.box_token}` }, body: JSON.stringify({ args: [{ request, viewId: view.viewer.viewId }] }) });
  assert.equal(statusOtherDevice.status, 404);
  const anonymousIssue = await fetch(`${base}/rpc/requests:target-view`, { method: "POST", body: JSON.stringify({ args: [query] }) });
  assert.equal(anonymousIssue.status, 401);
  store.enroll({ sessionId: "lead", projectSlug: request.projectSlug, enabled: false }); artifacts.adapter.onEnrollment(store.enrollment("lead"));
  store.enroll({ sessionId: "lead", projectSlug: request.projectSlug, enabled: true }); artifacts.adapter.onEnrollment(store.enrollment("lead"));
  assert.equal((await fetch(base + viewPath)).status, 404, "an off/on transition revokes the existing active-target ticket");
  const currentView = await rpc("requests:target-view", query);
  const currentViewPath = new URL(currentView.viewer.url).pathname;
  const foreign = await fetch(`${base}/rpc/requests:target-view`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ args: [{ ...query, request: { ...request, requestId: "foreign" } }] }) });
  assert.notEqual(foreign.status, 200);
  // A later incomplete trusted run cannot fall back to yesterday's green run.
  const incomplete = store.recordEvidence({ request, requestRevision: 1, sourceKey: "incomplete-run", kind: "verification", summary: "One check output is missing", observedAt: 11, payload: { ...replay.verification.payload, runId: "missing-check", observations: replay.verification.payload.observations.slice(0, 2) } });
  delivery.journal.put("verifier", "missing-check", { state: "completed", evidenceId: incomplete.id });
  assert.equal(projection.project(request).delivery.phase, "unknown");
  expireChecks = true;
  await assert.rejects(controller.run({ targetId: descriptor.targetId, terminal: { isTTY: true, question: async () => { throw new Error("must not ask again"); } } }), /lease expired/i);
  assert.equal(projection.project(request).delivery.phase, "unknown", "complete outputs from an expired lease cannot establish verification");
  assert.equal((await controller.reconcile())[0].state, "reconciled");
  assert.equal(projection.project(request).delivery.phase, "verified");
  clock += 60001;
  assert.equal(controller.freshness(descriptor.targetId).state, "stale", "cached target identity has a bounded lifetime");
  assert.equal(projection.project(request).delivery.phase, "unknown");
  await controller.refresh(descriptor.targetId);
  assert.equal(projection.project(request).delivery.phase, "verified");
  const latest = store.evidence({ request }).items.map((e) => e.item).filter((e) => e.kind === "verification").at(-1);
  const outputPath = join(descriptor.runnerRoot, `${latest.payload.observations[0].outputReceiptId}.json`);
  const originalOutput = await readFile(outputPath);
  await writeFile(outputPath, "missing actual check output");
  await controller.refresh(descriptor.targetId);
  assert.equal(projection.project(request).delivery.phase, "unknown", "lost output cannot retain old green");
  await writeFile(outputPath, originalOutput);
  await controller.refresh(descriptor.targetId);
  assert.equal(projection.project(request).delivery.phase, "verified");
  const servingPath = join(descriptor.runnerRoot, "serving.json");
  const serving = JSON.parse(await readFile(servingPath, "utf8"));
  serving.manifest.targetGeneration += 2; // isolated swap away-and-back
  await writeFile(servingPath, JSON.stringify(serving));
  assert.equal((await fetch(base + currentViewPath)).status, 404, "an old ticket cannot open another target generation");
  await writeFile(servingPath, JSON.stringify({ ...serving, manifest: { ...serving.manifest, targetGeneration: 1 } }));
  const revokedView = await rpc("requests:target-view", query);
  // Revoke the issuing device, not a caller-supplied viewer identity.
  await authEngine.revoke({ token });
  assert.equal((await fetch(base + new URL(revokedView.viewer.url).pathname)).status, 404);
  await writeFile(servingPath, JSON.stringify(serving));
  await assert.rejects(controller.readTarget({ request, requestRevision: 1, targetId: descriptor.targetId }), /changed/i);
  await controller.refresh(descriptor.targetId);
  assert.equal(controller.freshness(descriptor.targetId).state, "stale");
  const reopened = createFixtureController({ store, delivery, root: join(root, "runner"), projectsRoot: join(root, "projects") });
  assert.equal(reopened.freshness(descriptor.targetId).state, "reconciling", "a restart never inherits a perpetual green manifest cache");
  await controller.stop(descriptor.targetId); stopped = true;
  assert.deepEqual(await controller.reconcile(), [], "an explicitly stopped target is not automatically resurrected");
});
