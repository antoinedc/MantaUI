// Explicit node:test acceptance command, named .check.mjs so renderer Vitest
// discovery does not collect it. Model/timeline inputs are synthetic;
// all auth, RPC, receipt capture, reads,
// revision isolation and private artifact responses use registered modules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realServer, PROJECT, REVISE, CSV_BYTES, FINDING } from "./realServer.mjs";

const intent = (text, kind, requestId = null, resolvesIntakeId = null, notify = null) => JSON.stringify({ v: 1, intents: [{ kind, requestId, resolvesIntakeId, notify, title: kind === "revise" ? "Mockup totals first" : null, span: { start: 0, end: text.length, quote: text }, reason: "Synthetic registered acceptance attribution" }] });
const mockupId = (packet) => packet.candidates.find((r) => r.sourceSpans.some((s) => s.userMessageId === "msg_ask")).request.requestId;
async function world(t, generate) {
  const root = await mkdtemp(join(tmpdir(), "registered-clarification-"));
  let fixture;
  t.after(async () => { try { await fixture?.close(); } finally { await rm(root, { recursive: true, force: true }); } });
  fixture = await realServer(root, { generate });
  await fixture.rpc("requests:enroll", { sessionId: "ses_chat", projectSlug: PROJECT, enabled: true, mutationId: "enroll" });
  const rows = await fixture.seed();
  return { fixture, mockup: rows.find((r) => r.source.span.userMessageId === "msg_ask"), csv: rows.find((r) => r.source.span.userMessageId === "msg_csv") };
}
const conversation = (f) => f.rpc("requests:conversation", { sessionId: "ses_chat" });
const detail = async (f, request) => (await f.rpc("requests:detail", { request })).request;
async function resolve(f, row, historical = false) {
  const receipt = row.currentAnswer.artifacts[0];
  const response = await f.owner(`/api/requests/${row.request.requestId}/artifacts/${receipt.id}/resolve`, { method: "POST", body: { projectSlug: PROJECT, requestRevision: row.requestRevision, ...(historical ? { historical: true } : {}) } });
  assert.equal(response.status, 200); return response.json();
}
async function assertCsv(f, csv) {
  const current = await detail(f, csv.request);
  assert.equal(current.requestRevision, 1);
  assert.equal(current.currentAnswer.id, csv.currentAnswer.id);
  assert.equal(current.currentAnswer.finding, FINDING);
  assert.equal(current.currentAnswer.artifacts[0].sha256, csv.currentAnswer.artifacts[0].sha256);
  const artifact = await resolve(f, current);
  assert.equal(await (await f.owner(artifact.contentPath)).text(), CSV_BYTES);
  assert.equal(current.notifyPolicy, null);
}

test("registered HTTPS clarification revises only the intended overlapping ask, retains both spans and isolates historical bytes across reconnect", async (t) => {
  const ambiguous = "Make it put totals first and confirm inline";
  let selector;
  const { fixture: f, mockup, csv } = await world(t, (packet) => {
    if (packet.source?.text === ambiguous) return intent(ambiguous, "uncertain");
    if (packet.source?.text === REVISE) {
      assert.equal(packet.pendingClarifications.length, 1, "clarification must receive the server-issued unresolved intake");
      const pending = packet.pendingClarifications[0];
      assert.equal(pending.sourceSpan.userMessageId, "msg_ambiguous");
      selector = pending.intakeId;
      return intent(REVISE, "revise", mockupId(packet), selector);
    }
  });
  const v1 = await resolve(f, mockup);
  await f.human("msg_ambiguous", ambiguous);
  const pending = await conversation(f);
  assert.equal(pending.tracking.state, "partial");
  assert.equal(pending.tracking.message, "Tracking needs clarification — continue in chat");
  assert.deepEqual(pending.requests.map((r) => r.requestRevision), [1, 1]);
  await f.human("msg_revised", REVISE);
  const revised = await detail(f, mockup.request);
  assert.equal(revised.requestRevision, 2);
  assert.ok(selector?.startsWith("intake_"));
  assert.equal(revised.currentAnswer, null);
  assert.equal((await conversation(f)).tracking.state, "current");
  assert(revised.sourceSpans.some((s) => s.userMessageId === "msg_ambiguous" && s.quote === ambiguous));
  assert(revised.sourceSpans.some((s) => s.userMessageId === "msg_revised" && s.quote === REVISE));
  assert.equal((await f.owner(new URL(v1.viewer.url).pathname, { token: null })).status, 404);
  await f.completeRevision();
  const completed = await detail(f, mockup.request);
  assert.equal(completed.currentAnswer.finding, "Revised: totals first and inline confirmation.");
  const v2 = await resolve(f, completed);
  assert.equal(v2.artifact.label, v1.artifact.label);
  assert.notEqual(v2.artifact.sha256, v1.artifact.sha256);
  assert.match(await (await f.owner(v2.contentPath)).text(), /Total: 45/);
  const historical = await resolve(f, mockup, true);
  assert.match(await (await f.owner(new URL(historical.viewer.url).pathname, { token: null })).text(), /Private revision 1/);
  await assertCsv(f, csv);
  const before = await conversation(f);
  await f.restart();
  assert.deepEqual((await conversation(f)).requests, before.requests);
  assert.deepEqual((await detail(f, mockup.request)).sourceSpans, completed.sourceSpans);
  await assertCsv(f, csv);
  assert.deepEqual(f.errors, []);
});

test("registered HTTPS clarified consent needs independent confirmation, keeps both sources and never leaks into the overlapping ask or next revision", async (t) => {
  const ambiguous = "Notify me when it works.";
  const clarify = "I mean the private interactive mockup on Alpha fixture, not the CSV.";
  const packets = [];
  let confirmed = false;
  const { fixture: f, mockup, csv } = await world(t, (packet) => {
    if (packet.packet) {
      packets.push(packet);
      return JSON.stringify({ v: 1, decisions: [{ intentIndex: 0, confirmed, usesPriorPolicy: false, reason: "Synthetic independent assessment of the complete original and clarification" }] });
    }
    if (packet.source?.text === ambiguous) return intent(ambiguous, "uncertain");
    if (packet.source?.text === clarify) {
      assert.equal(packet.pendingClarifications.length, 1);
      assert.equal(packet.targets.length, 1);
      return intent(clarify, "follow_up", mockupId(packet), packet.pendingClarifications[0].intakeId,
        { condition: "verified", targetId: packet.targets[0].targetId, span: { start: 0, end: clarify.length, quote: clarify } });
    }
  });
  // Test-boundary target enumeration only. No B registration/dispatch,
  // verifier, delivery fixture or notification sender is implemented here.
  f.service().registerAdapters({ delivery: { listTargets: ({ projectSlug }) => {
    assert.equal(projectSlug, PROJECT);
    return [{ targetId: "fixture-alpha", name: "Alpha fixture", environment: "test" }];
  } } });
  await f.human("msg_notify", ambiguous);
  assert.equal((await conversation(f)).tracking.state, "partial");
  await f.human("msg_declined", clarify);
  assert.equal((await conversation(f)).tracking.state, "partial", "declined consent leaves the original unassigned");
  assert.equal((await detail(f, mockup.request)).notifyPolicy, null);
  confirmed = true;
  await f.human("msg_confirmed", clarify);
  assert.equal((await conversation(f)).tracking.state, "current");
  const consented = await detail(f, mockup.request);
  assert.equal(consented.requestRevision, 1, "notification-only clarification cannot revise work");
  assert.deepEqual(consented.notifyPolicy, { enabled: true, sourceSpan: { userMessageId: "msg_notify", start: 0, end: ambiguous.length, quote: ambiguous }, clarificationSpan: { userMessageId: "msg_confirmed", start: 0, end: clarify.length, quote: clarify }, requestRevision: 1, targetId: "fixture-alpha", condition: "verified" });
  assert.equal(packets.length, 2, "each new clarification gets its own independent assessment");
  for (const packet of packets) {
    assert.equal(packet.packet.source.text, clarify);
    assert.equal(packet.packet.pendingClarifications[0].text, ambiguous);
    assert.equal(packet.intents[0].requestId, mockup.request.requestId);
  }
  await assertCsv(f, csv);
  await f.restart();
  assert.deepEqual((await detail(f, mockup.request)).notifyPolicy, consented.notifyPolicy);
  assert.equal(packets.length, 2, "reconnect reuses accepted consent without another assessment");
  await f.human("msg_revised", REVISE);
  assert.equal((await detail(f, mockup.request)).requestRevision, 2);
  assert.equal((await detail(f, mockup.request)).notifyPolicy, null, "new work revision cannot inherit consent");
  await assertCsv(f, csv);
  assert.equal((await conversation(f)).requests.length, 2);
  assert.deepEqual(f.errors, []);
});
