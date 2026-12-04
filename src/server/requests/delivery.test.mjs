import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { git } from "./snapshots.mjs";
import { createRequestDelivery, currentRequestLaunch, currentUntrackedLaunch } from "./delivery.mjs";

async function world(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "request-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createRequestStore({ path: join(root, "state.sqlite"), now: () => 10 });
  store.enroll({ sessionId: "lead", projectSlug: "pilot-1234567890", enabled: true });
  store.reserveHuman({ sessionId: "lead", messageId: "human", text: "Build the seeded table", createdAt: 10 });
  store.delivered({ sessionId: "lead", messageId: "human", origin: "user" });
  const source = { userMessageId: "human", start: 0, end: 22, quote: "Build the seeded table" };
  const args = { agent: "dev", title: "Sort table", brief: "Implement both directions", source };
  const body = { ...args, sessionID: "lead", messageID: "assistant", callID: "call" };
  const messages = [{ info: { id: "assistant", role: "assistant", agent: "build" }, parts: [{ type: "tool", tool: "agent_handoff", callID: "call", state: { status: "running", input: args, time: { start: 11 } } }] }];
  const warnings = [];
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), listMessages: async () => messages, warn: (...a) => warnings.push(a.join(" ")), ...options });
  t.after(() => { delivery.close(); store.close(); });
  const classify = () => store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: 22, quote: source.quote }, title: "Sort table" }] });
  return { store, delivery, messages, args, body, classify, root, warnings };
}

// Another live tool call of the lead with these exact arguments.
function call(w, args, callID) {
  w.messages[0].parts.push({ type: "tool", tool: "agent_handoff", callID, state: { status: "running", input: args, time: { start: 11 } } });
  return { ...args, sessionID: "lead", messageID: "assistant", callID };
}
const trackedLaunch = (counter) => async (input) => { counter.inputs.push(input); if (currentRequestLaunch()) currentRequestLaunch().beginLaunch(); else counter.untracked.push(currentUntrackedLaunch()?.reason); return { ok: true }; };
const counter = () => ({ inputs: [], untracked: [] });

test("a pending classification never holds a launch: it attaches to an implicit request the classification later adopts", async (t) => {
  const w = await world(t);
  const c = counter();
  const started = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: trackedLaunch(c) });
  assert.equal(started.status, "started", JSON.stringify(started));
  assert.equal(c.inputs.length, 1);
  assert.equal(c.untracked.length, 0);
  assert.equal(w.store.detail(started.request).request.title, "Sort table", "the task title names the implicit request");
  w.classify();
  const read = w.store.readList({ sessionId: "lead" });
  assert.equal(read.requests.length, 1, "the classification adopts the implicit request instead of duplicating it");
  assert.equal(read.requests[0].request.requestId, started.request.requestId);
  const replay = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: trackedLaunch(c) });
  assert.equal(replay.operationId, started.operationId);
  assert.equal(c.inputs.length, 1, "an identical replay never launches again");
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, brief: "Changed" }, launch: trackedLaunch(c) }), /input|call/i);
});

test("a launch with no source attaches to the latest ask; no stage is asked for or recorded", async (t) => {
  const w = await world(t); w.classify();
  const c = counter();
  const { source: _s, ...args } = w.args;
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, args, "no-source"), launch: trackedLaunch(c) });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal("stage" in result, false, "the reply carries no stage");
  assert.equal("stage" in w.store.context({ sessionId: "lead" }).operations[0], false, "the operation carries no stage");
  assert.equal(result.request.requestId, w.store.readList({ sessionId: "lead" }).requests[0].request.requestId);
  const review = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...args, agent: "reviewer", title: "Review it" }, "reviewer"), launch: trackedLaunch(c) });
  assert.equal(c.inputs.length, 2, "an agent whose name says review is launched like any other, without a revision input");
  assert.ok(review.ok);
});

test("a follow-up-only latest message ('status?') attaches the work to the earlier ask", async (t) => {
  const w = await world(t); w.classify();
  w.store.reserveHuman({ sessionId: "lead", messageId: "status", text: "status?", createdAt: 10 });
  w.store.delivered({ sessionId: "lead", messageId: "status", origin: "user" });
  w.store.classify({ sessionId: "lead", messageId: "status", intents: [{ kind: "follow_up", span: { start: 0, end: 7, quote: "status?" } }] });
  const c = counter();
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, source: { userMessageId: "status", start: 0, end: 7, quote: "status?" } }, "status-call"), launch: trackedLaunch(c) });
  assert.equal(result.status, "started");
  assert.equal(result.request.requestId, w.store.readList({ sessionId: "lead" }).requests[0].request.requestId);
});

test("a stale revision, a pre-enrollment source and a cross-project target all attach and launch", async (t) => {
  const w = await world(t); w.classify();
  const first = w.store.readList({ sessionId: "lead" }).requests[0];
  const text = "Also sort descending";
  w.store.reserveHuman({ sessionId: "lead", messageId: "revise", text, createdAt: 10 });
  w.store.delivered({ sessionId: "lead", messageId: "revise", origin: "user" });
  w.store.classify({ sessionId: "lead", messageId: "revise", intents: [{ kind: "revise", requestId: first.request.requestId, title: "Sort both ways", span: { start: 0, end: text.length, quote: text } }] });
  const c = counter();
  const stale = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, requestRevision: 1 }, "stale"), launch: trackedLaunch(c) });
  assert.equal(stale.status, "started", JSON.stringify(stale));
  assert.equal(stale.requestRevision, 2, "a revision conflict attaches to the latest revision");
  const before = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, title: "Old ask", source: { userMessageId: "before-enrollment", start: 0, end: 3, quote: "old" } }, "pre-enrollment"), launch: trackedLaunch(c) });
  assert.equal(before.ok, true, JSON.stringify(before));
  const cross = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, title: "In another project", project: "other-0123456789" }, "cross"), launch: trackedLaunch(c) });
  assert.equal(cross.ok, true, JSON.stringify(cross));
  assert.equal(c.inputs.length, 3);
  const crossDesign = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, title: "Cross design", project: "other-0123456789", agent: "ops" }, "cross-2"), launch: trackedLaunch(c) });
  assert.equal(crossDesign.ok, true);
  const attached = w.delivery.journal.rows("dispatch").find((r) => r.input.callID === "cross-2");
  assert.ok(attached, "the cross-project handoff is tracked");
  assert.deepEqual(w.store.requestProjects({ projectSlug: "pilot-1234567890", requestId: attached.acceptedInput.requestId }), ["pilot-1234567890", "other-0123456789"], "the explicit project labels the request");
  assert.equal(w.store.context({ sessionId: "lead" }).requests.find((r) => r.request.requestId === attached.acceptedInput.requestId).project, "other-0123456789");
  const tracking = { request: { projectSlug: "pilot-1234567890", requestId: attached.acceptedInput.requestId }, targetProject: "other-0123456789" };
  const delivery = createRequestDelivery({ store: w.store, path: join(w.root, "state.sqlite"), repositoryOf: async (dir) => ({ slug: dir, canonicalId: `path:${dir}` }) });
  t.after(() => delivery.close());
  assert.equal((await delivery.validateDirectory("other-0123456789", tracking)).projectSlug, "other-0123456789", "the handoff's project folder is accepted");
  await assert.rejects(delivery.validateDirectory("unrelated-0123456789", tracking), { code: "not_found" });
});

test("nothing to attach, an untracked conversation or a failing store: the work starts untracked and says why", async (t) => {
  const w = await world(t);
  w.store.enroll({ sessionId: "empty", projectSlug: "pilot-1234567890", enabled: true });
  const c = counter();
  const lone = { ...w.args, title: "Lone" };
  w.messages.push({ info: { id: "empty-assistant", role: "assistant" }, parts: [{ type: "tool", tool: "agent_handoff", callID: "empty-call", state: { status: "running", input: lone, time: { start: 11 } } }] });
  const body = { ...lone, sessionID: "empty", messageID: "empty-assistant", callID: "empty-call" };
  const nothing = await w.delivery.dispatch({ tool: "agent_handoff", input: body, launch: trackedLaunch(c) });
  assert.equal(nothing.ok, true);
  assert.equal(nothing.tracking.state, "untracked");
  assert.match(c.untracked[0], /no delivered human message/);
  assert.equal(c.inputs[0].source, undefined, "tracking fields are dropped from an untracked launch");
  assert.ok(w.warnings.some((m) => /untracked/.test(m)), "the reason is logged");
  const replay = await w.delivery.dispatch({ tool: "agent_handoff", input: body, launch: trackedLaunch(c) });
  assert.equal(c.inputs.length, 1, "an untracked launch replays without a second launch");
  assert.equal(replay.tracking.state, "untracked");
  const stranger = await w.delivery.dispatch({ tool: "delegate", input: { sessionID: "stranger", messageID: "m", callID: "c", prompt: "x", source: w.args.source }, launch: trackedLaunch(c) });
  assert.equal(stranger.ok, true);
  assert.equal(c.inputs.at(-1).source, undefined, "an untracked launch drops the tracking fields");
  w.store.context = () => { throw new Error("database is locked"); };
  const broken = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, title: "Broken store" }, "broken"), launch: trackedLaunch(c) });
  assert.equal(broken.ok, true);
  assert.match(broken.tracking.reason, /store is unavailable/);
});

test("a tracked preparation that throws before launch starts the work untracked instead of refusing", async (t) => {
  const w = await world(t); w.classify();
  const c = counter();
  let calls = 0;
  const launch = async (input) => { calls++; if (currentRequestLaunch()) throw Object.assign(new Error("The execution folder isn't the enrolled request project"), { code: "not_found" }); return trackedLaunch(c)(input); };
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.tracking.state, "untracked");
  assert.equal(calls, 2);
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch })).tracking.state, "untracked");
  assert.equal(calls, 2, "replay returns the untracked reply");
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

test("an unknown send never relaunches on replay; a new tool call from the lead still starts", async (t) => {
  const w = await world(t); w.classify();
  let launches = 0;
  const launch = async () => { launches++; if (currentRequestLaunch()) { currentRequestLaunch().beginLaunch(); throw new Error("lost acknowledgement"); } return { ok: true }; };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(first.code, "START_UNKNOWN");
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch })).code, "START_UNKNOWN");
  assert.equal(launches, 1);
  const second = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, w.args, "second"), launch });
  assert.equal(second.ok, true);
  assert.equal(second.tracking.state, "untracked");
  assert.equal(launches, 2);
});

async function classifiedFirstLaunch(t) {
  const w = await world(t); w.classify();
  let launches = 0;
  const launch = async () => { currentRequestLaunch()?.beginLaunch(); launches++; return { ok: true }; };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  return { w, launch, first, count: () => launches };
}

test("a new call after finished work starts (untracked without a new round); a fix with new evidence is tracked", async (t) => {
  const { w, launch, first, count } = await classifiedFirstLaunch(t);
  w.store.transitionOperation(first.operationId, "terminal");
  w.messages[0].parts.push({ ...w.messages[0].parts[0], callID: "fresh-call" });
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "fresh-call" }, launch })).tracking.state, "untracked");
  assert.equal(count(), 2);
  const finding = w.store.recordEvidence({ request: first.request, requestRevision: 1, sourceKey: "support", kind: "finding", summary: "Fix required", payload: { text: "descending is ascending" }, observedAt: 10 });
  const args = { ...w.args, inputEvidenceIds: [finding.id] };
  w.messages[0].parts.push({ ...w.messages[0].parts[0], callID: "fix-call", state: { status: "running", input: args, time: { start: 11 } } });
  const fix = await w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "fix-call", inputEvidenceIds: [finding.id] }, launch });
  assert.equal(fix.ok, true);
  assert.equal(fix.status, "started");
  assert.equal(count(), 3);
  w.store.transitionOperation(fix.operationId, "terminal");
  w.messages[0].parts.push({ ...w.messages[0].parts.at(-1), callID: "reuse-finding" });
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "reuse-finding", inputEvidenceIds: [finding.id] }, launch })).tracking.state, "untracked");
  assert.equal(count(), 4);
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

function reopenDelivery(t, root) {
  const path = join(root, "state.sqlite");
  const reopened = createRequestStore({ path, now: () => 10 });
  const delivery = createRequestDelivery({ store: reopened, path });
  t.after(() => { delivery.close(); reopened.close(); });
  return { reopened, delivery };
}

test("a reservation left waiting by an older build launches once when it binds, and a live replay never waits", async (t) => {
  const w = await world(t);
  const facts = { key: JSON.stringify(["lead", "assistant", "call"]), hash: null, tool: "agent_handoff", input: w.body, acceptedInput: w.body, verified: {} };
  const pending = w.store.reserveOperation({ sessionId: "lead", messageId: "assistant", callId: "call", agent: "dev", source: w.args.source, dispatchRecord: facts, intent: { tool: "agent_handoff" } });
  assert.equal(pending.status, "pending_binding");
  w.classify();
  let launches = 0;
  const launch = async () => { currentRequestLaunch()?.beginLaunch(); launches++; return { ok: true }; };
  await w.delivery.reconcile({ launch: { agent_handoff: launch } });
  await w.delivery.reconcile({ launch: { agent_handoff: launch } });
  assert.equal(launches, 1);
  assert.equal(w.store.resolvePending(pending.operationId).status, "started");
});

test("reservation and verified dispatch facts survive a stop at the old split-write boundary", async (t) => {
  const w = await world(t); w.classify();
  const reserve = w.store.reserveOperation;
  w.store.reserveOperation = (input) => { reserve(input); throw new Error("synthetic stop after reservation commit"); };
  let launches = 0;
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: async () => { currentRequestLaunch().beginLaunch(); launches++; return { ok: true }; } });
  assert.equal(result.status, "started", "the committed reservation is the call's operation: it launches once, tracked");
  w.store.reserveOperation = reserve;
  w.delivery.close(); w.store.close();
  const { delivery } = reopenDelivery(t, w.root);
  assert.equal(delivery.journal.rows("dispatch").length, 1);
  await delivery.reconcile({ launch: { agent_handoff: async () => { currentRequestLaunch().beginLaunch(); launches++; return { ok: true }; } } });
  await delivery.reconcile();
  assert.equal(launches, 1);
});

test("one conversation, two messages about two different projects: a cross-project handoff attaches to the right request", async (t) => {
  const w = await world(t);
  w.store.classify({ sessionId: "lead", messageId: "human", intents: [{ kind: "new", span: { start: 0, end: 22, quote: "Build the seeded table" }, title: "Seeded table", project: "ronda-0a1b2c3d4e" }] });
  const text = "Fix the tenant login";
  w.store.reserveHuman({ sessionId: "lead", messageId: "tenant", text, createdAt: 10 });
  w.store.delivered({ sessionId: "lead", messageId: "tenant", origin: "user" });
  w.store.classify({ sessionId: "lead", messageId: "tenant", intents: [{ kind: "new", span: { start: 0, end: text.length, quote: text }, title: "Tenant login", project: "tenanture-1b2c3d4e5f" }] });
  const requests = w.store.readList({ sessionId: "lead" }).requests;
  const byTitle = (title) => requests.find((r) => r.title === title).request;
  assert.deepEqual(w.store.requestProjects(byTitle("Seeded table")), ["pilot-1234567890", "ronda-0a1b2c3d4e"]);
  assert.deepEqual(w.store.requestProjects(byTitle("Tenant login")), ["pilot-1234567890", "tenanture-1b2c3d4e5f"]);
  const c = counter();
  const { source: _s, ...args } = w.args;
  const ronda = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...args, title: "Ronda work", project: "ronda-0a1b2c3d4e" }, "to-ronda"), launch: trackedLaunch(c) });
  assert.equal(ronda.status, "started", JSON.stringify(ronda));
  assert.equal(ronda.request.requestId, byTitle("Seeded table").requestId, "the older ask about that project, not the newest message");
  const tenanture = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...args, title: "Tenanture work", project: "tenanture-1b2c3d4e5f", agent: "ops" }, "to-tenanture"), launch: trackedLaunch(c) });
  assert.equal(tenanture.request.requestId, byTitle("Tenant login").requestId);
  assert.deepEqual(w.store.requestProjects(byTitle("Seeded table")), ["pilot-1234567890", "ronda-0a1b2c3d4e"], "neither request was relabelled");
});

test("resume only continues this caller's own operation with the same input: unknown, foreign or changed IDs start nothing", async (t) => {
  const { w, launch, first, count } = await classifiedFirstLaunch(t);
  assert.equal(count(), 1);
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, resumeOperationId: "op_unknown" }, "unknown"), launch }), { code: "not_found" });
  w.store.enroll({ sessionId: "other", projectSlug: "pilot-1234567890", enabled: true });
  const foreignArgs = { ...w.args, resumeOperationId: first.operationId };
  w.messages.push({ info: { id: "other-assistant", role: "assistant" }, parts: [{ type: "tool", tool: "agent_handoff", callID: "foreign", state: { status: "running", input: foreignArgs, time: { start: 11 } } }] });
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...foreignArgs, sessionID: "other", messageID: "other-assistant", callID: "foreign" }, launch }), { code: "not_found" });
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, brief: "Changed", resumeOperationId: first.operationId }, "changed"), launch }), { code: "idempotency_conflict" });
  await assert.rejects(w.delivery.dispatch({ tool: "delegate", input: { sessionID: "stranger", messageID: "m", callID: "c", prompt: "x", resumeOperationId: "op_unknown" }, launch }), { code: "not_found" }, "even outside a tracked conversation");
  assert.equal(count(), 1, "nothing new was launched");
  const same = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, resumeOperationId: first.operationId }, "same"), launch });
  assert.equal(same.operationId, first.operationId);
  assert.equal(count(), 1);
});

test("the pre-review barrier only fires for a launch that could be an independent review of that revision", async (t) => {
  const prepared = [];
  const w = await world(t, { snapshots: { prepare: async ({ revision }) => { prepared.push(revision.id); return { directory: "/synthetic" }; } } });
  w.classify();
  const launch = async () => { currentRequestLaunch()?.beginLaunch(); return { ok: true }; };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  const revision = w.store.recordEvidence({ request: first.request, requestRevision: 1, attemptId: first.attemptId, sourceKey: "revision-dev", kind: "revision", summary: "Committed output", payload: { commitSha: "c0", treeSha: "t0" }, observedAt: 10 });
  w.store.transitionOperation(first.operationId, "terminal");
  const finding = w.store.recordEvidence({ request: first.request, requestRevision: 1, sourceKey: "support", kind: "finding", summary: "More to do", payload: { text: "handle the empty table" }, observedAt: 10 });
  const barrier = [];
  w.delivery.setBeforeReview(async ({ operation }) => { barrier.push(operation.operationId); return null; });
  // Another development task by the same agent, launched on that revision before any review: the real revision, no barrier.
  const second = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, title: "More work", inputEvidenceIds: [revision.id, finding.id] }, "second-dev"), launch });
  assert.equal(second.status, "started", JSON.stringify(second));
  assert.deepEqual(barrier, [], "the fault barrier never saw a launch by the agent that wrote the revision");
  assert.deepEqual(prepared, [revision.id], "it was launched on the real revision");
  w.store.transitionOperation(second.operationId, "terminal");
  // A launch by a different agent on the same revision is the one the barrier is for.
  const review = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, agent: "checker", title: "Review it", inputEvidenceIds: [revision.id] }, "review"), launch });
  assert.equal(review.status, "started", JSON.stringify(review));
  assert.deepEqual(barrier, [review.operationId]);
});

test("a task that finishes without leaving a different commit than its prepared checkout records no revision; one that commits does", async (t) => {
  const repo = join(await mkdtemp(join(tmpdir(), "request-delivery-repo-")), "r");
  t.after(() => rm(join(repo, ".."), { recursive: true, force: true }));
  await mkdir(repo);
  const g = (...args) => git(repo, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args]);
  await g("init", "-q"); await writeFile(join(repo, "a.txt"), "one\n"); await g("add", "."); await g("commit", "-qm", "seed");
  const root = await mkdtemp(join(tmpdir(), "request-delivery-snap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const w = await world(t, { snapshotRoot: join(root, "snapshots"), repositoryOf: async () => ({ slug: "pilot-1234567890", canonicalId: "path:synthetic" }) });
  w.classify();
  const revisions = (request) => w.store.evidence({ request, limit: 50 }).items.map((e) => e.item).filter((e) => e.kind === "revision");
  async function runTask(callID, change, inputEvidenceIds) {
    const started = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, title: callID, ...(inputEvidenceIds ? { inputEvidenceIds } : {}) }, callID), launch: async () => { currentRequestLaunch()?.beginLaunch(); return { ok: true }; } });
    assert.equal(started.status, "started", JSON.stringify(started));
    const job = { id: started.jobId, childSessionID: started.childSessionId, launch: { messageId: started.launchMessageId }, parentDirectory: repo, executionDirectory: repo, status: "done",
      requestTracking: { request: started.request, requestRevision: started.requestRevision, operationId: started.operationId, attemptId: started.attemptId, inputEvidenceIds: [] } };
    await w.delivery.jobPrepared(job);
    await change?.();
    await w.delivery.afterJobEnded(job);
    return started.request;
  }
  const request = await runTask("plan-only");
  assert.deepEqual(revisions(request), [], "a plan or report that changed nothing is not a new code version");
  const finding = w.store.recordEvidence({ request, requestRevision: 1, sourceKey: "support", kind: "finding", summary: "More to do", payload: { text: "change a.txt" }, observedAt: 10 });
  await runTask("with-commit", async () => { await writeFile(join(repo, "a.txt"), "two\n"); await g("add", "."); await g("commit", "-qm", "change"); }, [finding.id]);
  assert.equal(revisions(request).length, 1, "a task that left a new commit records it");
});
