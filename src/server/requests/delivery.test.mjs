import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestDelivery, currentRequestLaunch } from "./delivery.mjs";

async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "request-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
  store.enroll({ sessionId: "lead", projectSlug: "pilot-1234567890", enabled: true });
  store.reserveHuman({ sessionId: "lead", messageId: "human", text: "Build the seeded table", createdAt: 10 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  const source = { userMessageId: "human", start: 0, end: 22, quote: "Build the seeded table" };
  const args = { agent: "dev", title: "Sort table", brief: "Implement both directions", source, stage: "develop" };
  const body = { ...args, sessionID: "lead", messageID: "assistant", callID: "call" };
  const messages = [{ info: { id: "assistant", role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_handoff", callID: "call", state: { status: "running", input: args, time: { start: 11 } } }] }];
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), listMessages: async () => messages });
  t.after(() => { delivery.close(); store.close(); });
  const classify = () => store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: 22, quote: source.quote }, title: "Sort table" }] });
  return { store, delivery, messages, args, body, classify, root };
}

test("dispatch holds pending source then resumes once, replaying completed calls before consume", async (t) => {
  const w = await world(t);
  let launches = 0;
  const launch = async (input) => { currentRequestLaunch().beginLaunch(); launches++; assert.equal(input.brief, w.args.brief); return { ok: true, jobId: "reserved" }; };
  const pending = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(pending.status, "pending_binding");
  assert.equal(launches, 0);
  w.classify();
  w.messages[0].parts[0].state.status = "completed";
  await w.delivery.reconcile({ launch: { agent_handoff: launch } });
  const replay = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(replay.status, "started");
  assert.equal(launches, 1);
  assert.equal(replay.operationId, pending.operationId);
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, brief: "Changed" }, launch }), /input|call/i);
});

test("source/stage and exact invocation are required, not the sole open request", async (t) => {
  const w = await world(t); w.classify();
  let launches = 0;
  const launch = async () => { launches++; return { ok: true }; };
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, source: undefined }, launch }), /call|source|request/i);
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, stage: undefined }, launch }), /call|stage|request/i);
  assert.equal(launches, 0);
});

test("opt-out restores generic delegation but preserves tracked invocation replay", async (t) => {
  const w = await world(t); w.classify();
  let tracked = 0, legacy = 0;
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: async () => { currentRequestLaunch().beginLaunch(); tracked++; return { ok: true }; } });
  w.store.enroll({ sessionId: "lead", projectSlug: "pilot-1234567890", enabled: false });
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: async () => { throw new Error("must replay"); } })).operationId, result.operationId);
  let normal;
  await assert.doesNotReject(async () => { normal = await w.delivery.dispatch({ tool: "delegate", input: { sessionID: "lead", prompt: "ordinary" }, launch: async () => { legacy++; return { ok: true }; } }); });
  assert.equal(normal.ok, true);
  assert.equal(tracked, 1); assert.equal(legacy, 1);
});

test("unknown send never launches again, including a new tool call id", async (t) => {
  const w = await world(t); w.classify();
  let launches = 0;
  const launch = async () => { currentRequestLaunch().beginLaunch(); launches++; throw new Error("lost acknowledgement"); };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(first.code, "START_UNKNOWN");
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch })).code, "START_UNKNOWN");
  w.messages[0].parts.push({ ...w.messages[0].parts[0], callID: "second" });
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "second" }, launch }), /pending/i);
  assert.equal(launches, 1);
});

test("a new call ID cannot relaunch terminal work without an authorized new round", async (t) => {
  const w = await world(t); w.classify();
  let launches = 0;
  const launch = async () => { currentRequestLaunch().beginLaunch(); launches++; return { ok: true }; };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  w.store.transitionOperation(first.operationId, "terminal");
  w.messages[0].parts.push({ ...w.messages[0].parts[0], callID: "fresh-call" });
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "fresh-call" }, launch }), { code: "ROUND_REQUIRED" });
  assert.equal(launches, 1);
  const finding = w.store.recordEvidence({ request: first.request, requestRevision: 1, sourceKey: "support", kind: "finding", summary: "Fix required", payload: { text: "descending is ascending" }, observedAt: 10 });
  const args = { ...w.args, inputEvidenceIds: [finding.id] };
  w.messages[0].parts.push({ ...w.messages[0].parts[0], callID: "fix-call", state: { status: "running", input: args, time: { start: 11 } } });
  const fix = await w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "fix-call", inputEvidenceIds: [finding.id] }, launch });
  assert.equal(fix.ok, true);
  assert.equal(launches, 2);
  w.store.transitionOperation(fix.operationId, "terminal");
  w.messages[0].parts.push({ ...w.messages[0].parts.at(-1), callID: "reuse-finding" });
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "reuse-finding", inputEvidenceIds: [finding.id] }, launch }), { code: "ROUND_REQUIRED" });
  assert.equal(launches, 2);
});

test("scoped context pages recover displaced durable evidence after restart and dispatch accepts its exact ID", async (t) => {
  const w = await world(t); w.classify();
  w.store.enroll({ sessionId: "foreign", projectSlug: "pilot-1234567890", enabled: true });
  const request = w.store.context({ sessionId: "lead" }).requests[0].request;
  const required = w.store.recordEvidence({ request, requestRevision: 1, sourceKey: "old-finding", kind: "finding", summary: "C1 sort failure", payload: { text: "descending is ascending" }, observedAt: 10 });
  for (let n = 0; n < 21; n++) w.store.recordEvidence({ request, requestRevision: 1, sourceKey: `new-${n}`, kind: "finding", summary: "Other observation", payload: { text: `extra ${n}` }, observedAt: 10 });
  const first = w.store.context({ sessionId: "lead" });
  assert.ok(first.nextCursor, "partial evidence must have a continuation");
  assert.equal(first.eligible.evidence.some((e) => e.id === required.id), false);
  w.store.close();
  const reopened = createRequestStore({ path: join(w.root, "state.sqlite"), now: () => 10 });
  const delivery = createRequestDelivery({ store: reopened, path: join(w.root, "state.sqlite"), listMessages: async () => w.messages });
  t.after(() => { delivery.close(); reopened.close(); });
  const next = reopened.context({ sessionId: "lead", cursor: first.nextCursor });
  assert.equal(next.projectionRevision, first.projectionRevision);
  assert.ok(next.eligible.findings.some((e) => e.id === required.id));
  assert.throws(() => reopened.context({ sessionId: "foreign", cursor: first.nextCursor }), { code: "stale_cursor" });
  assert.throws(() => reopened.context({ sessionId: "lead", cursor: `${first.nextCursor}a` }), { code: "stale_cursor" });
  w.messages[0].parts[0].state.input = { ...w.args, inputEvidenceIds: [required.id] };
  let result;
  await assert.doesNotReject(async () => { result = await delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, inputEvidenceIds: [required.id] }, launch: async () => { currentRequestLaunch().beginLaunch(); return { ok: true }; } }); });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.throws(() => reopened.context({ sessionId: "lead", cursor: first.nextCursor }), { code: "stale_cursor" }, "a mutation cannot mix context watermarks");
});

test("restart adoption reads matching job, child and exact prompt; a missing store never proves another launch safe", async (t) => {
  const w = await world(t); w.classify();
  let launches = 0;
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: async () => { currentRequestLaunch().beginLaunch(); launches++; throw new Error("lost send acknowledgement"); } });
  const op = w.store.resolvePending(result.operationId);
  let childReads = 0, promptReads = 0, childFound = false;
  const reopened = createRequestDelivery({ store: w.store, path: join(w.root, "state.sqlite"),
    readJobs: async () => [{ id: op.jobId, inputHash: w.delivery.journal.operationHash(op.operationId), childSessionID: op.childSessionId, requestTracking: { operationId: op.operationId }, launch: { messageId: op.launchMessageId } }],
    readChild: async () => { childReads++; return { state: childFound ? "found" : "unknown" }; },
    readPrompt: async (sid, mid) => { promptReads++; assert.equal(sid, op.childSessionId); assert.equal(mid, op.launchMessageId); return { state: "found" }; },
  });
  t.after(() => reopened.close());
  await reopened.reconcile();
  assert.equal(w.store.resolvePending(op.operationId).status, "unknown");
  assert.equal(childReads, 1); assert.equal(promptReads, 1);
  childFound = true; await reopened.reconcile();
  assert.equal(w.store.resolvePending(op.operationId).status, "started");
  assert.equal(launches, 1);
});

test("recovery refuses an unresolved selector once and still launches unrelated pending work", async (t) => {
  const w = await world(t);
  const launch = async () => { currentRequestLaunch().beginLaunch(); return { ok: true }; };
  const bad = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  const text = "Build second";
  w.store.reserveHuman({ sessionId: "lead", messageId: "second", text, createdAt: 10 });
  w.store.delivered({ sessionId: "lead", messageId: "second", origin: "user" });
  const args = { ...w.args, source: { userMessageId: "second", start: 0, end: text.length, quote: text } };
  const body = { ...args, sessionID: "lead", messageID: "second-assistant", callID: "second-call" };
  w.messages.push({ info: { id: body.messageID, role: "assistant" }, parts: [{ type: "tool", tool: "agent_handoff", callID: body.callID, state: { status: "running", input: args, time: { start: 11 } } }] });
  const good = await w.delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  w.store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", title: "First", span: { start: 0, end: 9, quote: w.args.source.quote.slice(0, 9) } }, { kind: "new", title: "Other", span: { start: 10, end: 22, quote: w.args.source.quote.slice(10) } }] });
  w.store.classify({ sessionId: "lead", messageId: "second", intents: [{ kind: "new", title: text, span: { start: 0, end: text.length, quote: text } }] });
  w.delivery.close(); w.store.close(); // synthetic restart, no live state
  let launches = 0;
  const reopened = createRequestStore({ path: join(w.root, "state.sqlite"), now: () => 10 });
  const delivery = createRequestDelivery({ store: reopened, path: join(w.root, "state.sqlite") });
  t.after(() => { delivery.close(); reopened.close(); });
  await assert.doesNotReject(delivery.reconcile({ launch: { agent_handoff: async () => { currentRequestLaunch().beginLaunch(); launches++; return { ok: true }; } } }));
  let disposition;
  assert.doesNotThrow(() => { disposition = reopened.resolvePending(bad.operationId); });
  assert.equal(disposition.status, "never_started");
  assert.equal(reopened.resolvePending(good.operationId).status, "started");
  await delivery.reconcile();
  assert.equal(launches, 1);
});

test("reservation and verified dispatch facts survive a stop at the old split-write boundary", async (t) => {
  const w = await world(t); w.classify();
  const reserve = w.store.reserveOperation;
  w.store.reserveOperation = (input) => { reserve(input); throw new Error("synthetic stop after reservation commit"); };
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: async () => { throw new Error("not reached"); } }), /synthetic stop/);
  w.store.reserveOperation = reserve;
  w.delivery.close(); w.store.close();
  let launches = 0;
  const reopened = createRequestStore({ path: join(w.root, "state.sqlite"), now: () => 10 });
  const delivery = createRequestDelivery({ store: reopened, path: join(w.root, "state.sqlite") });
  t.after(() => { delivery.close(); reopened.close(); });
  assert.equal(delivery.journal.rows("dispatch").length, 1);
  await delivery.reconcile({ launch: { agent_handoff: async () => { currentRequestLaunch().beginLaunch(); launches++; return { ok: true }; } } });
  await delivery.reconcile();
  assert.equal(launches, 1);
});
