import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestDelivery, currentRequestLaunch, currentUntrackedLaunch, OPEN_LAUNCHES_SQL } from "./delivery.mjs";
import { DatabaseSync } from "node:sqlite";
import { git } from "./snapshots.mjs";
import { continueJob } from "../delegate.mjs";
import { failedTask, roundWorld } from "../fixtures/delegateRoundWorld.mjs";
import { writeFile, readFile, symlink, stat } from "node:fs/promises";

async function world(t, extra = {}) {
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
  const delivery = createRequestDelivery({ store, path: join(root, "state.sqlite"), listMessages: async () => messages, warn: (...a) => warnings.push(a.join(" ")),
    isLed: async (sid) => sid === "lead", snapshotRoot: join(root, "snapshots"), repositoryOf: async () => ({ slug: "pilot-1234567890", canonicalId: "path:synthetic" }), ...extra });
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

/** The user changes their request afterwards. */
function revise(w, requestId) {
  const text = "Also sort descending";
  w.store.reserveHuman({ sessionId: "lead", messageId: "revise", text, createdAt: 10 });
  w.store.delivered({ sessionId: "lead", messageId: "revise", origin: "user" });
  w.store.classify({ sessionId: "lead", messageId: "revise", intents: [{ kind: "revise", requestId, title: "Sort both ways", span: { start: 0, end: text.length, quote: text } }] });
}

test("a stale revision, a pre-enrollment source and a cross-project target all attach and launch", async (t) => {
  const w = await world(t); w.classify();
  const first = w.store.readList({ sessionId: "lead" }).requests[0];
  revise(w, first.request.requestId);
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

test("an unknown send never relaunches on replay; a new tool call from the lead still starts, tracked", async (t) => {
  const w = await world(t); w.classify();
  let launches = 0, lose = true;
  const launch = async () => { launches++; if (currentRequestLaunch()) { currentRequestLaunch().beginLaunch(); if (lose) throw new Error("lost acknowledgement"); return { ok: true }; } return { ok: true }; };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(first.code, "START_UNKNOWN");
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch })).code, "START_UNKNOWN");
  assert.equal(launches, 1);
  lose = false;
  const second = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, w.args, "second"), launch });
  assert.equal(second.ok, true);
  assert.equal(second.status, "started", "the same agent on the same request is new work, not held behind the unconfirmed one");
  assert.equal(second.tracking, undefined);
  assert.equal(launches, 2);
});

async function classifiedFirstLaunch(t) {
  const w = await world(t); w.classify();
  let launches = 0;
  const launch = async () => { currentRequestLaunch()?.beginLaunch(); launches++; return { ok: true }; };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  return { w, launch, first, count: () => launches };
}

test("a new call after finished work is tracked as new work on the request; no continuation or evidence is demanded", async (t) => {
  const { w, launch, first, count } = await classifiedFirstLaunch(t);
  w.store.transitionOperation(first.operationId, "terminal");
  w.messages[0].parts.push({ ...w.messages[0].parts[0], callID: "fresh-call" });
  const again = await w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "fresh-call" }, launch });
  assert.equal(again.status, "started");
  assert.equal(again.tracking, undefined, "tracked, not untracked");
  assert.notEqual(again.attemptId, first.attemptId);
  assert.equal(count(), 2);
  w.store.transitionOperation(again.operationId, "terminal");
  const note = w.store.recordEvidence({ request: first.request, requestRevision: 1, sourceKey: "support", kind: "report", summary: "Fix required", payload: { text: "descending is ascending", label: "needs a fix" }, observedAt: 10 });
  const args = { ...w.args, inputEvidenceIds: [note.id] };
  w.messages[0].parts.push({ ...w.messages[0].parts[0], callID: "fix-call", state: { status: "running", input: args, time: { start: 11 } } });
  const fix = await w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "fix-call", inputEvidenceIds: [note.id] }, launch });
  assert.equal(fix.status, "started");
  assert.equal(count(), 3);
  w.store.transitionOperation(fix.operationId, "terminal");
  // The same evidence given to the same agent again is just another piece of work.
  w.messages[0].parts.push({ ...w.messages[0].parts.at(-1), callID: "reuse-report" });
  const reuse = await w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "reuse-report", inputEvidenceIds: [note.id] }, launch });
  assert.equal(reuse.status, "started");
  assert.equal(count(), 4);
  assert.equal(w.store.readList({ sessionId: "lead" }).requests[0].attempts.count, 4);
});

test("scoped context pages recover displaced durable evidence after restart and dispatch accepts its exact ID", async (t) => {
  const w = await world(t); w.classify();
  w.store.enroll({ sessionId: "foreign", projectSlug: "pilot-1234567890", enabled: true });
  const request = w.store.context({ sessionId: "lead" }).requests[0].request;
  const required = w.store.recordEvidence({ request, requestRevision: 1, sourceKey: "old-finding", kind: "report", summary: "C1 sort failure", payload: { text: "descending is ascending" }, observedAt: 10 });
  for (let n = 0; n < 21; n++) w.store.recordEvidence({ request, requestRevision: 1, sourceKey: `new-${n}`, kind: "report", summary: "Other observation", payload: { text: `extra ${n}` }, observedAt: 10 });
  const first = w.store.context({ sessionId: "lead" });
  assert.ok(first.nextCursor, "partial evidence must have a continuation");
  assert.equal(first.eligible.evidence.some((e) => e.id === required.id), false);
  w.store.close();
  const reopened = createRequestStore({ path: join(w.root, "state.sqlite"), now: () => 10 });
  const delivery = createRequestDelivery({ store: reopened, path: join(w.root, "state.sqlite"), listMessages: async () => w.messages });
  t.after(() => { delivery.close(); reopened.close(); });
  const next = reopened.context({ sessionId: "lead", cursor: first.nextCursor });
  assert.equal(next.projectionRevision, first.projectionRevision);
  assert.ok(next.eligible.reports.some((e) => e.id === required.id));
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

test("an unconfirmed launch whose job record the box released as never started is settled once, with no re-reading of its session", async (t) => {
  const w = await world(t); w.classify();
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: async () => { currentRequestLaunch().beginLaunch(); throw new Error("lost send acknowledgement"); } });
  const op = w.store.resolvePending(result.operationId);
  assert.equal(op.status, "unknown");
  let childReads = 0, promptReads = 0;
  // The box's sweep released the launch (record kept: failed, launchState never_started) but the request's operation was left "unknown".
  const released = { id: op.jobId, status: "failed", launchState: "never_started", endReason: "never-started", childSessionID: op.childSessionId, requestTracking: { operationId: op.operationId }, launch: { messageId: op.launchMessageId } };
  const reopened = createRequestDelivery({ store: w.store, path: join(w.root, "state.sqlite"),
    readJobs: async () => [released],
    readChild: async () => { childReads++; return { state: "missing" }; },
    readPrompt: async () => { promptReads++; return { state: "missing" }; },
  });
  t.after(() => reopened.close());
  await reopened.reconcile();
  assert.equal(w.store.resolvePending(op.operationId).status, "never_started");
  const readsAfterFirst = childReads + promptReads;
  await reopened.reconcile(); await reopened.reconcile();
  assert.equal(childReads + promptReads, readsAfterFirst, "later passes don't read the never-created session again");
  assert.equal(w.store.resolvePending(op.operationId).status, "never_started");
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

test("resume only continues this caller's own operation with the same intent: unknown, foreign or changed IDs start nothing", async (t) => {
  const { w, launch, first, count } = await classifiedFirstLaunch(t);
  assert.equal(count(), 1);
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, resumeOperationId: "op_unknown" }, "unknown"), launch }), { code: "not_found" });
  w.store.enroll({ sessionId: "other", projectSlug: "pilot-1234567890", enabled: true });
  const foreignArgs = { ...w.args, resumeOperationId: first.operationId };
  w.messages.push({ info: { id: "other-assistant", role: "assistant" }, parts: [{ type: "tool", tool: "agent_handoff", callID: "foreign", state: { status: "running", input: foreignArgs, time: { start: 11 } } }] });
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...foreignArgs, sessionID: "other", messageID: "other-assistant", callID: "foreign" }, launch }), { code: "not_found" });
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, agent: "reviewer", resumeOperationId: first.operationId }, "changed"), launch }), { code: "idempotency_conflict" }, "a different agent is a different launch (a reworded brief is not: the stored one runs)");
  await assert.rejects(w.delivery.dispatch({ tool: "delegate", input: { sessionID: "stranger", messageID: "m", callID: "c", prompt: "x", resumeOperationId: "op_unknown" }, launch }), { code: "not_found" }, "even outside a tracked conversation");
  assert.equal(count(), 1, "nothing new was launched");
  const same = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, resumeOperationId: first.operationId, now: "Trying once more" }, "same"), launch });
  assert.equal(same.operationId, first.operationId);
  assert.equal(count(), 1);
});

// ---- retrying a launch that never started (a full box, then a free slot) -------------------------------------------------------------
const FULL = "All background slots on this box are busy right now";
// A box that refuses every launch until `open`; a refusal comes before the launch boundary, as the delegate's cap check does.
function gate({ crossBeforeRefusing = false } = {}) {
  const g = { open: false, inputs: [], untracked: [], started: 0 };
  g.launch = async (input) => {
    g.inputs.push(input);
    const tracked = currentRequestLaunch();
    currentUntrackedLaunch()?.arm?.(); // what delegate's startJob does at its entry
    if (!g.open) { if (crossBeforeRefusing) (tracked ?? currentUntrackedLaunch())?.beginLaunch?.(); return { ok: false, error: FULL }; }
    if (tracked) tracked.beginLaunch(); else g.untracked.push(currentUntrackedLaunch()?.reason);
    g.started++;
    return { ok: true };
  };
  return g;
}
const resumeCall = (w, op, over = {}, id = `retry-${Math.random()}`) => call(w, { ...w.args, ...over, resumeOperationId: op }, id);
async function refusedFirst(t, options) {
  const w = await world(t); w.classify();
  const g = gate(options);
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: g.launch });
  return { w, g, first };
}

test("a launch refused by a full box is retried by its operation id once a slot is free: the original brief runs, tracked, exactly once", async (t) => {
  const { w, g, first } = await refusedFirst(t);
  assert.equal(first.ok, false); assert.equal(first.launchState, "never_started");
  assert.equal(w.store.resolvePending(first.operationId).status, "never_started");
  g.open = true;
  // the scheduled retry rewrote the brief (same intent, different wording): the stored brief is what runs
  const retry = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, { brief: "Both directions, implemented", ask: "ask_added" }), launch: g.launch });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.status, "started");
  assert.equal(retry.operationId, first.operationId, "the same operation, not a second identity");
  assert.equal(g.inputs.at(-1).brief, w.args.brief, "the persisted original input was launched");
  assert.equal(g.started, 1); assert.deepEqual(g.untracked, [], "it stayed tracked");
  assert.deepEqual(retry.resume, { usedOriginalInput: true });
  assert.equal(w.store.resolvePending(first.operationId).status, "started");
  // delivering the same retry again, or retrying a started operation, never launches again
  const again = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId), launch: g.launch });
  assert.equal(again.operationId, first.operationId); assert.equal(g.started, 1);
});

test("a retry may name the ask differently: an id in place of a title runs the stored launch", async (t) => {
  const w = await world(t); w.classify();
  const g = gate();
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, ask: "Slow calendar" }, "first"), launch: g.launch });
  g.open = true;
  const retry = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, { ask: "ask_1234" }), launch: g.launch });
  assert.equal(retry.status, "started", JSON.stringify(retry));
  assert.equal(g.inputs.at(-1).ask, "Slow calendar");
});

test("a retry while the box is still full is refused again, harmlessly, and the operation stays retryable", async (t) => {
  const { w, g, first } = await refusedFirst(t);
  const stillFull = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId), launch: g.launch });
  assert.equal(stillFull.ok, false); assert.equal(stillFull.launchState, "never_started"); assert.match(stillFull.error, /busy/);
  assert.equal(g.started, 0);
  g.open = true;
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId), launch: g.launch })).status, "started");
  assert.equal(g.started, 1);
});

test("tracking turned off after the refusal never blocks the retry: the work starts untracked and nothing says tracking refused it", async (t) => {
  const { w, g, first } = await refusedFirst(t);
  w.store.enroll({ sessionId: "lead", projectSlug: "pilot-1234567890", enabled: false });
  g.open = true;
  const retry = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, { brief: "Reworded" }), launch: g.launch });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.tracking.state, "untracked");
  assert.match(g.untracked[0], /tracking is off/i, "the reason names the real cause");
  assert.equal(g.inputs.at(-1).brief, w.args.brief, "the original input, not the retry's wording");
  assert.equal(g.inputs.at(-1).resumeOperationId, undefined);
  assert.equal(g.started, 1);
});

test("an earlier build's false 'Tracking is off' reply on a never-started operation no longer blocks a retry", async (t) => {
  const { w, g, first } = await refusedFirst(t);
  const rec = w.delivery.journal.rows("dispatch").find((r) => r.operationId === first.operationId);
  w.delivery.journal.put("dispatch", rec.key, { ...rec, reply: { ok: false, code: "not_enrolled", error: "Tracking is off; nothing was started", launchState: "never_started", operationId: first.operationId } });
  g.open = true;
  const retry = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId), launch: g.launch });
  assert.equal(retry.status, "started", JSON.stringify(retry));
  assert.equal(g.started, 1);
});

test("the recovery sweep never tells a never-started launch that tracking is off", async (t) => {
  const { w, g, first } = await refusedFirst(t);
  const rec = w.delivery.journal.rows("dispatch").find((r) => r.operationId === first.operationId);
  const { reply: _reply, ...bare } = rec;
  w.delivery.journal.put("dispatch", rec.key, bare); // a refusal whose reply was never saved
  await w.delivery.reconcile({ launch: { agent_handoff: g.launch } });
  const saved = w.delivery.journal.rows("dispatch").find((r) => r.operationId === first.operationId).reply;
  assert.doesNotMatch(saved.error, /tracking is off/i);
  assert.equal(saved.launchState, "never_started");
  g.open = true;
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId), launch: g.launch })).status, "started");
});

test("two retries delivered together launch once", async (t) => {
  const { w, g, first } = await refusedFirst(t);
  g.open = true;
  const slow = g.launch;
  g.launch = async (input) => { await new Promise((r) => setTimeout(r, 20)); return slow(input); };
  const both = await Promise.all([
    w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, {}, "one"), launch: g.launch }),
    w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, {}, "two"), launch: g.launch }),
  ]);
  assert.equal(g.started, 1, JSON.stringify(both));
  assert.equal(both.filter((r) => r.status === "started").length >= 1, true);
  assert.ok(both.every((r) => r.operationId === first.operationId));
});

test("a retry whose intent changed, or that isn't this conversation's verified call, starts nothing", async (t) => {
  const { w, g, first } = await refusedFirst(t);
  g.open = true;
  const refuse = (input, expected, tool = "agent_handoff") => assert.rejects(w.delivery.dispatch({ tool, input, launch: g.launch }), expected);
  await refuse(resumeCall(w, first.operationId, { agent: "reviewer" }), { code: "idempotency_conflict" });
  await refuse(resumeCall(w, first.operationId, { project: "other-0123456789" }), { code: "idempotency_conflict" });
  await refuse(resumeCall(w, first.operationId, { model: "x/y" }), { code: "idempotency_conflict" });
  const cross = call(w, { prompt: "ordinary", resumeOperationId: first.operationId }, "other-tool"); w.messages[0].parts.at(-1).tool = "delegate";
  await refuse(cross, { code: "idempotency_conflict" }, "delegate");
  w.store.enroll({ sessionId: "other", projectSlug: "pilot-1234567890", enabled: true });
  const args = { ...w.args, resumeOperationId: first.operationId };
  w.messages.push({ info: { id: "other-assistant", role: "assistant" }, parts: [{ type: "tool", tool: "agent_handoff", callID: "foreign", state: { status: "running", input: args, time: { start: 11 } } }] });
  await refuse({ ...args, sessionID: "other", messageID: "other-assistant", callID: "foreign" }, { code: "not_found" });
  await refuse({ ...resumeCall(w, first.operationId), callID: "never-made" }, { code: "NOT_BOUND" });
  assert.equal(g.started, 0);
  assert.equal(w.store.resolvePending(first.operationId).status, "never_started", "the operation is untouched");
});

test("a refusal that crossed the launch boundary is never retried as if nothing had happened", async (t) => {
  const { w, g, first } = await refusedFirst(t, { crossBeforeRefusing: true });
  assert.equal(first.code, "START_UNKNOWN");
  g.open = true;
  const retry = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId), launch: g.launch });
  assert.equal(retry.code, "START_UNKNOWN");
  assert.equal(g.started, 0);
});

test("work that fell back to untracked and was refused by a full box is retried by id; one that started untracked is not", async (t) => {
  const w = await world(t); w.classify();
  const g = gate();
  const trackedFails = async (input) => { if (currentRequestLaunch()) throw Object.assign(new Error("checkout couldn't be prepared"), { code: "unavailable" }); return g.launch(input); };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: trackedFails });
  assert.equal(first.ok, false); assert.equal(first.launchState, "never_started", JSON.stringify(first));
  const op = w.delivery.journal.rows("dispatch")[0].operationId;
  g.open = true;
  const retry = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, op, { brief: "Reworded" }), launch: trackedFails });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(g.started, 1); assert.equal(g.inputs.at(-1).brief, w.args.brief);
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, op), launch: trackedFails })).ok, true);
  assert.equal(g.started, 1, "a launch that started untracked is final");
});

test("a retry arriving while the operation's own untracked fallback is still running launches nothing", async (t) => {
  const w = await world(t); w.classify();
  const g = gate(); g.open = true;
  let release;
  const held = new Promise((r) => { release = r; });
  const launch = async (input) => {
    if (currentRequestLaunch()) throw Object.assign(new Error("checkout couldn't be prepared"), { code: "unavailable" }); // falls back to untracked
    await held; return g.launch(input);
  };
  const first = w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  await new Promise((r) => setTimeout(r, 20));
  const op = w.delivery.journal.rows("dispatch")[0].operationId;
  const meanwhile = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, op), launch });
  assert.equal(meanwhile.code, "OPERATION_PENDING");
  release();
  assert.equal((await first).ok, true);
  assert.equal(g.started, 1, "the work started once");
});

// The reviewer's case: refused (full) → tracking off → the untracked launch starts, then its acknowledgement is lost.
async function lostAckAfterRefusal(t) {
  const { w, g, first } = await refusedFirst(t);
  w.store.enroll({ sessionId: "lead", projectSlug: "pilot-1234567890", enabled: false });
  let starts = 0, lose = true;
  const launch = async (input) => {
    currentUntrackedLaunch()?.arm?.(); currentUntrackedLaunch()?.beginLaunch?.(); // effects begin
    starts++;
    if (lose) throw new Error("lost acknowledgement");
    return { ok: true };
  };
  return { w, g, first, launch, starts: () => starts, ack: () => { lose = false; } };
}

test("an untracked retry whose acknowledgement is lost is never started a second time: not by another retry, a recovery pass or a restart", async (t) => {
  const { w, first, launch, starts, ack } = await lostAckAfterRefusal(t);
  const lost = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, {}, "r1"), launch });
  assert.equal(lost.code, "START_UNKNOWN", JSON.stringify(lost));
  assert.equal(starts(), 1);
  assert.equal(w.store.resolvePending(first.operationId).status, "never_started", "the store alone can't tell; the durable guard can");
  ack();
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, {}, "r2"), launch })).code, "START_UNKNOWN");
  await w.delivery.reconcile({ launch: { agent_handoff: launch } });
  assert.equal(starts(), 1, "repeated retry and recovery start nothing");
  // a restart: new store and delivery on the same files
  w.delivery.close(); w.store.close();
  const store = createRequestStore({ path: join(w.root, "state.sqlite"), now: () => 10 });
  const delivery = createRequestDelivery({ store, path: join(w.root, "state.sqlite"), listMessages: async () => w.messages, warn: () => {}, repositoryOf: async () => ({ slug: "pilot-1234567890", canonicalId: "path:synthetic" }) });
  t.after(() => { delivery.close(); store.close(); });
  await delivery.reconcile({ launch: { agent_handoff: launch } });
  const after = await delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, {}, "r3"), launch });
  assert.equal(after.code, "START_UNKNOWN");
  await delivery.reconcile({ launch: { agent_handoff: launch } });
  assert.equal(starts(), 1, "still one start after the restart");
  assert.equal(delivery.journal.rows("dispatch").find((r) => r.operationId === first.operationId).reply.code, "START_UNKNOWN", "recovery didn't turn the unconfirmed state into a clean refusal");
});

test("an untracked fallback that loses its acknowledgement on the first call is likewise never started twice", async (t) => {
  const w = await world(t); w.classify();
  let starts = 0;
  const launch = async () => {
    if (currentRequestLaunch()) throw Object.assign(new Error("checkout couldn't be prepared"), { code: "unavailable" });
    currentUntrackedLaunch().arm(); currentUntrackedLaunch().beginLaunch(); starts++; throw new Error("lost acknowledgement");
  };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  assert.equal(first.code, "START_UNKNOWN");
  const op = w.delivery.journal.rows("dispatch")[0].operationId;
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, op), launch })).code, "START_UNKNOWN");
  assert.equal((await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch })).code, "START_UNKNOWN");
  assert.equal(starts, 1);
});

test("when the durable guard can't be written, the untracked launch doesn't start, and a later retry may", async (t) => {
  const { w, first, launch, starts, ack } = await lostAckAfterRefusal(t);
  const put = w.delivery.journal.put;
  w.delivery.journal.put = (kind, id, data) => { if (data?.reply?.code === "START_UNKNOWN") throw new Error("disk full"); return put(kind, id, data); }; // only the guard fails
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, {}, "blocked"), launch }), /disk full/);
  assert.equal(starts(), 0, "nothing started without a guard");
  w.delivery.journal.put = put; ack();
  const retry = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId, {}, "after"), launch });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(starts(), 1);
});

test("a request revised after the refusal: the retry attaches to its latest revision", async (t) => {
  const { w, g, first } = await refusedFirst(t);
  revise(w, w.store.context({ sessionId: "lead" }).requests[0].request.requestId);
  g.open = true;
  const retry = await w.delivery.dispatch({ tool: "agent_handoff", input: resumeCall(w, first.operationId), launch: g.launch });
  assert.equal(retry.status, "started", JSON.stringify(retry));
  assert.equal(retry.requestRevision, 2);
  assert.deepEqual(g.untracked, []);
});

// ---- plain-fact reports and code versions -------------------------------------------------------------------------------------------
const reportCall = (w, tool, sessionID, args, callID) => {
  w.messages[0].parts.push({ type: "tool", tool, callID, state: { status: "running", input: args, time: { start: 11 } } });
  return { ...args, sessionID, messageID: "assistant", callID };
};
const author = ["-c", "user.name=Test", "-c", "user.email=test@test.invalid"];
async function repo(w, name = "repo") {
  const dir = join(w.root, name);
  await git(w.root, ["init", "-q", "-b", "main", dir]);
  await writeFile(join(dir, "app.txt"), "one\n");
  await git(dir, ["add", "."]); await git(dir, [...author, "commit", "-qm", "start"]);
  return dir;
}
const commit = async (dir, file, text) => { await writeFile(join(dir, file), text); await git(dir, ["add", "."]); await git(dir, [...author, "commit", "-qm", file]); };
// A tracked job on `directory`, prepared the way delegate prepares it (so the checkout is recorded), ready to be ended.
async function trackedJob(w, directory, callID) {
  let tracking;
  const launch = async () => { tracking = currentRequestLaunch().requestTracking; currentRequestLaunch().beginLaunch(); return { ok: true }; };
  w.messages[0].parts.push({ type: "tool", tool: "agent_handoff", callID, state: { status: "running", input: w.args, time: { start: 11 } } });
  const started = await w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID }, launch });
  assert.equal(started.status, "started", JSON.stringify(started));
  const job = { id: started.jobId, childSessionID: started.childSessionId, launch: { messageId: started.launchMessageId }, requestTracking: tracking, executionDirectory: directory, parentDirectory: directory, status: "running" };
  await w.delivery.jobPrepared(job);
  return { job, started };
}
const kindsOf = (w) => w.store.evidence({ request: { projectSlug: "pilot-1234567890", requestId: w.store.context({ sessionId: "lead" }).requests[0].request.requestId }, limit: 50 }).items.map((i) => i.item.kind);

test("a report keeps the agent's own words, label and references; any verified tracked caller may write one, nothing is judged", async (t) => {
  const w = await world(t); w.classify();
  const request = w.store.context({ sessionId: "lead" }).requests[0].request;
  const input = reportCall(w, "request_report", "lead", { text: "The header is misaligned.\nSee the second screenshot.", label: "LGTM with caveats ", requestId: request.requestId }, "report-1");
  const reply = await w.delivery.report(input);
  assert.equal(reply.ok, true); assert.ok(reply.reportId);
  const row = w.store.readList({ sessionId: "lead" }).requests[0];
  assert.deepEqual({ label: row.work.latestReport.label, firstLine: row.work.latestReport.firstLine, agent: row.work.latestReport.agent }, { label: "LGTM with caveats ", firstLine: "The header is misaligned.", agent: "build" }, "the label and the caller's agent name are stored exactly as given");
  const stored = w.store.evidence({ request, limit: 10 }).items.map((i) => i.item).find((i) => i.kind === "report");
  assert.deepEqual([stored.payload.text, stored.payload.startedFromCodeVersion, stored.payload.checkoutUnchanged, stored.attemptId], ["The header is misaligned.\nSee the second screenshot.", null, null, null], "a lead has no checkout, so neither fact applies");
  assert.deepEqual(await w.delivery.report(input), reply, "an identical replay returns the first reply");
  assert.equal(kindsOf(w).filter((k) => k === "report").length, 1);
  await assert.rejects(w.delivery.report({ ...input, text: "changed" }), { code: "NOT_BOUND" }, "the call must still be the one that was made");
  // Reporting twice is two reports; one may refer to the other.
  const second = await w.delivery.report(reportCall(w, "request_report", "lead", { text: "Fixed now", requestId: request.requestId, refersTo: [reply.reportId] }, "report-2"));
  assert.notEqual(second.reportId, reply.reportId);
  assert.equal(w.store.readList({ sessionId: "lead" }).requests[0].work.latestReport.label, null);
});

test("a report is refused with a plain reason when its caller, request, code version or input isn't valid, and stores nothing", async (t) => {
  const w = await world(t); w.classify();
  const request = w.store.context({ sessionId: "lead" }).requests[0].request;
  const refused = async (args, expected, session = "lead") => { const before = kindsOf(w).length; await assert.rejects(w.delivery.report(reportCall(w, "request_report", session, args, `c-${Math.random()}`)), expected); assert.equal(kindsOf(w).length, before, "nothing stored"); };
  await refused({ text: "x", requestId: "req_nope" }, { code: "not_found" });
  await refused({ text: "x" }, { code: "invalid_input" }); // a lead must name the request
  await refused({ text: "x", requestId: request.requestId, codeVersionId: "ev_nope" }, { code: "invalid_input", message: "That code version isn't part of this request" });
  await refused({ text: "x", requestId: request.requestId, refersTo: ["ev_nope"] }, { code: "invalid_input", message: "That report isn't part of this request" });
  await refused({ text: "x".repeat(8193), requestId: request.requestId }, { code: "invalid_input" });
  await refused({ text: "x", label: "y".repeat(41), requestId: request.requestId }, { code: "invalid_input" });
  await refused({ text: "x", label: "bad\nlabel", requestId: request.requestId }, { code: "invalid_input" });
  await refused({ text: "x", requestId: request.requestId, verdict: "approved" }, { code: "invalid_input" });
  await refused({ text: "x", requestId: request.requestId }, { code: "NOT_BOUND", message: "Only tracked work or Manta's lead can report on a request" }, "stranger");
  // A code version of another request is not this request's.
  w.store.reserveHuman({ sessionId: "lead", messageId: "human-2", text: "Export a CSV", createdAt: 10 }); w.store.delivered({ sessionId: "lead", messageId: "human-2", origin: "user" });
  const [other] = w.store.classify({ sessionId: "lead", messageId: "human-2", intents: [{ kind: "new", span: { start: 0, end: 12, quote: "Export a CSV" }, title: "CSV" }] });
  const foreign = w.store.recordEvidence({ request: { projectSlug: "pilot-1234567890", requestId: other.requestId }, requestRevision: 1, sourceKey: "foreign", kind: "code-version", summary: "v", payload: { commitSha: "f".repeat(40) }, observedAt: 10 });
  await refused({ text: "x", requestId: request.requestId, codeVersionId: foreign.id }, { code: "invalid_input", message: "That code version isn't part of this request" });
});

test("a tracked task's report carries two plain facts about its own checkout: it began on the named code version, and it is still what it began as", async (t) => {
  const w = await world(t); w.classify();
  const dir = await repo(w);
  const { job, started } = await trackedJob(w, dir, "launch-1");
  const head = await git(dir, ["rev-parse", "HEAD"]);
  const request = started.request;
  const version = w.store.recordEvidence({ request, requestRevision: 1, sourceKey: "base", kind: "code-version", summary: "v", payload: { commitSha: head, treeSha: "t" }, observedAt: 10 });
  const elsewhere = w.store.recordEvidence({ request, requestRevision: 1, sourceKey: "other", kind: "code-version", summary: "v", payload: { commitSha: "e".repeat(40), treeSha: "t" }, observedAt: 10 });
  const say = async (args, id) => { const reply = await w.delivery.report(reportCall(w, "request_report", job.childSessionID, args, id)); return w.store.evidence({ request, limit: 50 }).items.map((i) => i.item).find((i) => i.id === reply.reportId); };
  const unchanged = await say({ text: "Read it", label: "checked", codeVersionId: version.id }, "r1");
  assert.deepEqual([unchanged.payload.startedFromCodeVersion, unchanged.payload.checkoutUnchanged, unchanged.attemptId, unchanged.payload.agent], [true, true, started.attemptId, "dev"]);
  assert.equal((await say({ text: "No version named" }, "r2")).payload.startedFromCodeVersion, null);
  assert.equal((await say({ text: "Another version", codeVersionId: elsewhere.id }, "r3")).payload.startedFromCodeVersion, false);
  await writeFile(join(dir, "app.txt"), "edited\n");
  assert.equal((await say({ text: "After an edit" }, "r4")).payload.checkoutUnchanged, false, "an uncommitted edit");
  await git(dir, ["checkout", "--", "app.txt"]);
  assert.equal((await say({ text: "Reverted" }, "r5")).payload.checkoutUnchanged, true);
  await commit(dir, "new.txt", "x\n");
  assert.equal((await say({ text: "After a commit" }, "r6")).payload.checkoutUnchanged, false, "a new commit");
});

test("a report from a first round and from a follow-up round reads that round's own start", async (t) => {
  const w = await world(t); w.classify();
  const dir = await repo(w);
  const { job, started } = await trackedJob(w, dir, "launch-1");
  const request = started.request;
  const versionAt = async (key) => w.store.recordEvidence({ request, requestRevision: 1, sourceKey: key, kind: "code-version", summary: "v", payload: { commitSha: await git(dir, ["rev-parse", "HEAD"]), treeSha: "t" }, observedAt: 10 });
  const say = async (codeVersionId, id) => { const reply = await w.delivery.report(reportCall(w, "request_report", job.childSessionID, { text: id, codeVersionId }, id)); return w.store.evidence({ request, limit: 50 }).items.map((i) => i.item).find((i) => i.id === reply.reportId); };
  const facts = (r) => [r.payload.startedFromCodeVersion, r.payload.checkoutUnchanged, r.attemptId];
  const first = await versionAt("first");
  assert.deepEqual(facts(await say(first.id, "r1")), [true, true, started.attemptId]);

  await commit(dir, "fix.txt", "x\n");
  const second = await versionAt("second");
  // the follow-up round is the same session on a new attempt, prepared as delegate prepares it
  const round = w.delivery.journal.reserveRound(job, { jobId: "job_round_2", launchMessageId: "msg_round_2" });
  await w.delivery.jobPrepared({ ...job, id: "job_round_2", launch: { messageId: "msg_round_2" }, requestTracking: round.requestTracking });
  const attemptId = round.requestTracking.attemptId;
  assert.deepEqual(facts(await say(second.id, "r2")), [true, true, attemptId]);
  assert.deepEqual(facts(await say(first.id, "r3")), [false, true, attemptId]);
});

test("a task that starts in a folder with no repository, or a repository with no commit, is tracked like any other: its launch is recorded, and only the commits it leaves are code versions", async (t) => {
  const w = await world(t); w.classify();
  const versions = () => kindsOf(w).filter((k) => k === "code-version").length;
  const plainFolder = async (name) => { const dir = join(w.root, name); await mkdir(dir); await writeFile(join(dir, "page.md"), "one\n"); return dir; };
  // a plain folder; the task edits a file and commits nothing: no code version, and no other record of change
  const handbook = await plainFolder("handbook");
  const plain = await trackedJob(w, handbook, "plain-launch");
  assert.equal(w.store.detail(plain.started.request).request.title !== undefined, true, "the launch was recorded as started");
  await writeFile(join(handbook, "page.md"), "two\n");
  await w.delivery.afterJobEnded({ ...plain.job, status: "done" });
  assert.equal(versions(), 0);
  assert.deepEqual(kindsOf(w).filter((k) => k !== undefined && k !== "attempt"), ["work-ended"], "no 'uncommitted' record for a folder with no commit");
  // a plain folder where the task runs git init and commits: that commit is a code version
  const recipes = await plainFolder("recipes");
  const init = await trackedJob(w, recipes, "init-launch");
  await git(recipes, ["init", "-q"]); await git(recipes, ["add", "."]); await git(recipes, [...author, "commit", "-qm", "first"]);
  await w.delivery.afterJobEnded({ ...init.job, status: "done" });
  assert.equal(versions(), 1);
  // a repository with no commit yet behaves the same way
  const fresh = await plainFolder("fresh");
  await git(fresh, ["init", "-q"]);
  const unborn = await trackedJob(w, fresh, "unborn-launch");
  await git(fresh, ["add", "."]); await git(fresh, [...author, "commit", "-qm", "first"]);
  await w.delivery.afterJobEnded({ ...unborn.job, status: "done" });
  assert.equal(versions(), 2);
});

test("a task on a machine that left work only there is recorded as ended with uncommitted changes, though the checkout read here is clean", async (t) => {
  const w = await world(t); w.classify();
  const uncommitted = () => kindsOf(w).filter((k) => k === "ended-uncommitted").length;
  const end = async (name, onlyThere, dirty = false, more = {}) => {
    const dir = await repo(w, name);
    const { job } = await trackedJob(w, dir, `${name}-launch`);
    if (dirty) await writeFile(join(dir, "wip.txt"), "wip\n");
    await w.delivery.afterJobEnded({ ...job, status: "done", place: { on: "machine", onlyThere, ...more } });
    return uncommitted();
  };
  assert.equal(await end("back", false), 0);
  assert.equal(await end("left", true), 1);
  assert.equal(await end("both", true, true), 2, "one record for a task that is both");
  assert.equal(await end("saved", false, false, { uncommitted: true }), 3, "the box has it all, and it was still uncommitted");
});

test("the work-ended fact carries the commands the job's session still had running when it ended, and nothing more when none were", async (t) => {
  const w = await world(t); w.classify();
  const workEnded = (request, job) => w.store.evidence({ request, limit: 50 }).items.map((i) => i.item).find((i) => i.kind === "work-ended" && i.payload.jobId === job.id);
  const running = { checked: true, running: [{ command: "npm test", startedAt: 5 }] };
  const a = await trackedJob(w, await repo(w, "gate"), "gate-launch");
  await w.delivery.afterJobEnded({ ...a.job, status: "done", commandsAtEnd: running });
  assert.deepEqual(workEnded(a.started.request, a.job).payload.commandsAtEnd, running);
  const b = await trackedJob(w, await repo(w, "quiet-end"), "quiet-end-launch");
  await w.delivery.afterJobEnded({ ...b.job, status: "done" });
  assert.equal("commandsAtEnd" in workEnded(b.started.request, b.job).payload, false);
});

test("a job that ended with no recorded launch records nothing, refuses nothing, and its operation is settled as never started", async (t) => {
  const w = await world(t); w.classify();
  const lost = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: async () => { currentRequestLaunch().beginLaunch(); throw new Error("died before the job was bound"); } });
  assert.equal(lost.code, "START_UNKNOWN");
  const op = w.store.resolvePending(lost.operationId);
  const job = { id: op.jobId, childSessionID: op.childSessionId, requestTracking: { operationId: op.operationId, attemptId: op.attemptId, request: op.request }, status: "failed" };
  await assert.doesNotReject(w.delivery.afterJobEnded(job));
  assert.equal(w.store.resolvePending(op.operationId).status, "never_started");
  assert.equal(w.delivery.journal.rows("terminal").length, 0, "no end was recorded for work that never began");
  await assert.doesNotReject(w.delivery.afterJobEnded(job), "and again");
});

// A repository whose files include a symlink (CLAUDE.md -> AGENTS.md is the common one) and a submodule entry.
async function repoWithLinks(w, name) {
  const dir = await repo(w, name);
  await symlink("app.txt", join(dir, "LINK.md"));
  await mkdir(join(dir, "vendor", "sub"), { recursive: true }); // an uninitialised submodule is an empty folder
  await git(dir, ["update-index", "--add", "--cacheinfo", `160000,${await git(dir, ["rev-parse", "HEAD"])},vendor/sub`]);
  await git(dir, ["add", "LINK.md"]); await git(dir, [...author, "commit", "-qm", "links"]);
  assert.match(await git(dir, ["ls-files", "--stage"]), /^120000 /m, "the fixture really tracks a symlink");
  assert.match(await git(dir, ["ls-files", "--stage"]), /^160000 /m, "and a submodule entry");
  return dir;
}

test("a repository that tracks a symlink or a submodule is tracked like any other: its start is recorded, and the commit it leaves is a code version", async (t) => {
  const w = await world(t); w.classify();
  const dir = await repoWithLinks(w, "links");
  const { job, started } = await trackedJob(w, dir, "links-launch");
  assert.equal(w.delivery.journal.get("job", job.id).before.commitSha, await git(dir, ["rev-parse", "HEAD"]), "the start fact is recorded");
  const say = async (args, id) => { const reply = await w.delivery.report(reportCall(w, "request_report", job.childSessionID, args, id)); return w.store.evidence({ request: started.request, limit: 50 }).items.map((i) => i.item).find((i) => i.id === reply.reportId); };
  assert.equal((await say({ text: "Looked" }, "links-report-1")).payload.checkoutUnchanged, true, "a report's own-checkout fact reads through a symlinked checkout");
  await commit(dir, "feature.txt", "feature\n");
  assert.equal((await say({ text: "Changed" }, "links-report-2")).payload.checkoutUnchanged, false);
  await w.delivery.afterJobEnded({ ...job, status: "done" });
  const version = w.store.evidence({ request: started.request, limit: 50 }).items.map((i) => i.item).find((i) => i.kind === "code-version");
  assert.equal(version.payload.commitSha, await git(dir, ["rev-parse", "HEAD"]), "the commit is captured although the tree has a link");
  assert.equal(w.store.context({ sessionId: job.childSessionID }).attempt.status, "terminal");
});

test("a read-only task in a checkout with untracked and ignored files still records its start", async (t) => {
  const w = await world(t); w.classify();
  const dir = await repo(w, "busy");
  await writeFile(join(dir, ".gitignore"), "node_modules/\n"); await git(dir, ["add", "."]); await git(dir, [...author, "commit", "-qm", "ignore"]);
  await mkdir(join(dir, "node_modules")); await writeFile(join(dir, "node_modules", "x"), "x"); await writeFile(join(dir, "scratch.txt"), "x");
  const { job } = await trackedJob(w, dir, "busy-launch");
  assert.equal(w.delivery.journal.get("job", job.id).before.commitSha, await git(dir, ["rev-parse", "HEAD"]));
});

test("a code version a launch names starts from a checkout of exactly that commit, links included", async (t) => {
  const w = await world(t); w.classify();
  const dir = await repoWithLinks(w, "named");
  const snapshot = await w.delivery.snapshots.capture({ directory: dir, key: "named", committedOnly: true });
  const version = w.store.recordEvidence({ request: w.store.context({ sessionId: "lead" }).requests[0].request, requestRevision: 1, sourceKey: "named", kind: "code-version", summary: "v", payload: { commitSha: snapshot.commitSha, treeSha: snapshot.treeSha, snapshotReceiptId: snapshot.snapshotReceiptId }, observedAt: 10 });
  let checkout;
  const launch = async () => { checkout = currentRequestLaunch().checkout; currentRequestLaunch().beginLaunch(); return { ok: true }; };
  w.messages[0].parts.push({ type: "tool", tool: "agent_handoff", callID: "named-call", state: { status: "running", input: { ...w.args, inputEvidenceIds: [version.id] }, time: { start: 11 } } });
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: { ...w.body, callID: "named-call", inputEvidenceIds: [version.id] }, launch });
  assert.equal(result.status, "started", JSON.stringify(result));
  assert.equal(await git(checkout.directory, ["rev-parse", "HEAD"]), snapshot.commitSha);
});

test("a code version is recorded only when the job left a commit its checkout didn't have; a no-change task records none", async (t) => {
  const w = await world(t); w.classify();
  const versions = () => kindsOf(w).filter((k) => k === "code-version").length;
  // A plan-only task: it ended on the commit it began on.
  const planDir = await repo(w, "plan");
  const plan = await trackedJob(w, planDir, "plan-launch");
  await w.delivery.afterJobEnded({ ...plan.job, status: "done" });
  assert.equal(versions(), 0, "no change, no code version");
  assert.deepEqual(kindsOf(w).filter((k) => k !== undefined && k !== "attempt"), ["work-ended"]);
  // A job that committed.
  const buildDir = await repo(w, "build");
  const build = await trackedJob(w, buildDir, "build-launch");
  await commit(buildDir, "feature.txt", "feature\n");
  await w.delivery.afterJobEnded({ ...build.job, status: "done" });
  assert.equal(versions(), 1);
  const version = w.store.evidence({ request: build.started.request, limit: 50 }).items.map((i) => i.item).find((i) => i.kind === "code-version");
  assert.equal(version.payload.commitSha, await git(buildDir, ["rev-parse", "HEAD"]));
  assert.equal(version.attemptId, build.started.attemptId);
  // Ending twice is idempotent.
  await w.delivery.afterJobEnded({ ...build.job, status: "done" });
  assert.equal(versions(), 1);
  // A failed job that committed still left a commit it didn't have.
  const failedDir = await repo(w, "failed");
  const failed = await trackedJob(w, failedDir, "failed-launch");
  await commit(failedDir, "partial.txt", "partial\n");
  await w.delivery.afterJobEnded({ ...failed.job, status: "failed" });
  assert.equal(versions(), 2);
  // Uncommitted output is a plain fact and blocks nothing.
  const dirtyDir = await repo(w, "dirty");
  const dirty = await trackedJob(w, dirtyDir, "dirty-launch");
  await writeFile(join(dirtyDir, "wip.txt"), "wip\n");
  await w.delivery.afterJobEnded({ ...dirty.job, status: "done" });
  assert.equal(versions(), 2);
  assert.equal(kindsOf(w).filter((k) => k === "ended-uncommitted").length, 1);
  assert.equal(w.store.context({ sessionId: dirty.job.childSessionID }).attempt.status, "terminal");
  // A commit AND a later uncommitted note: both facts are recorded, the note never hides the commit.
  const mixedDir = await repo(w, "mixed");
  const mixed = await trackedJob(w, mixedDir, "mixed-launch");
  await commit(mixedDir, "done.txt", "done\n");
  await writeFile(join(mixedDir, "notes.md"), "scratch\n");
  await w.delivery.afterJobEnded({ ...mixed.job, status: "done" });
  assert.equal(versions(), 3, "the commit is a code version although the checkout ended dirty");
  const mixedVersion = w.store.evidence({ request: mixed.started.request, limit: 50 }).items.map((i) => i.item).find((i) => i.kind === "code-version" && i.attemptId === mixed.started.attemptId);
  assert.equal(mixedVersion.payload.commitSha, await git(mixedDir, ["rev-parse", "HEAD"]));
  assert.equal(kindsOf(w).filter((k) => k === "ended-uncommitted").length, 2, "and the dirty end is its own fact");
  assert.equal(w.store.context({ sessionId: mixed.job.childSessionID }).attempt.status, "terminal");
  // A file git ignores doesn't turn a no-change task into "uncommitted changes".
  const ignoredDir = await repo(w, "ignored");
  await writeFile(join(ignoredDir, ".gitignore"), "cache/\n"); await git(ignoredDir, ["add", "."]); await git(ignoredDir, [...author, "commit", "-qm", "ignore"]);
  const quiet = await trackedJob(w, ignoredDir, "ignored-launch");
  await mkdir(join(ignoredDir, "cache")); await writeFile(join(ignoredDir, "cache", "x"), "x");
  await w.delivery.afterJobEnded({ ...quiet.job, status: "done" });
  assert.equal(versions(), 3);
  assert.equal(kindsOf(w).filter((k) => k === "ended-uncommitted").length, 2, "still only the genuinely uncommitted ones");
  assert.equal(w.store.context({ sessionId: quiet.job.childSessionID }).attempt.status, "terminal");
});

// ---- saved code versions: a finished job's chat, and retention -----------------------------------------------------------------------
const exists = async (p) => { try { await stat(p); return true; } catch { return false; } };
// A code version of `dir`'s HEAD recorded on the lead's request, as a finished tracked job would have left it.
async function savedVersion(w, dir, key) {
  const snapshot = await w.delivery.snapshots.capture({ directory: dir, key, committedOnly: true });
  const request = w.store.context({ sessionId: "lead" }).requests[0].request;
  const version = w.store.recordEvidence({ request, requestRevision: 1, sourceKey: key, kind: "code-version", summary: "v", payload: { commitSha: snapshot.commitSha, treeSha: snapshot.treeSha, snapshotReceiptId: snapshot.snapshotReceiptId }, observedAt: 10 });
  return { snapshot, version, request };
}
const launchNaming = (w, version, callID, seen = {}) => {
  w.messages[0].parts.push({ type: "tool", tool: "agent_handoff", callID, state: { status: "running", input: { ...w.args, inputEvidenceIds: [version.id] }, time: { start: 11 } } });
  const launch = async () => { seen.checkout = currentRequestLaunch()?.checkout; seen.tracking = currentRequestLaunch()?.requestTracking; seen.launched = true; currentRequestLaunch()?.beginLaunch(); return { ok: true }; };
  return { launch, input: { ...w.body, callID, inputEvidenceIds: [version.id] }, seen };
};
// A read-only job that started from a named code version: its chat (`sessions`) lives in the temporary checkout.
async function namedReadOnlyJob(w, sessions, parent) {
  w.classify();
  const { version } = await savedVersion(w, parent, "named-input");
  const call = launchNaming(w, version, "named-call");
  const started = await w.delivery.dispatch({ tool: "agent_handoff", input: call.input, launch: call.launch });
  assert.equal(started.status, "started", JSON.stringify(started));
  const job = { id: started.jobId, childSessionID: started.childSessionId, launch: { messageId: started.launchMessageId }, requestTracking: call.seen.tracking, executionDirectory: call.seen.checkout.directory, parentDirectory: parent, requestCheckout: call.seen.checkout, status: "done" };
  sessions.set(job.childSessionID, job.executionDirectory);
  await w.delivery.jobPrepared(job);
  return job;
}
const chatWorld = (t) => {
  const sessions = new Map(), moves = [], faults = { move: null };
  const extra = {
    readChild: async (id) => sessions.has(id) ? { state: "found", session: { directory: sessions.get(id) } } : { state: "missing" },
    moveSession: async (id, directory) => { if (faults.move) throw faults.move; moves.push([id, directory]); sessions.set(id, directory); },
    moveWait: { attempts: 3, intervalMs: 1 },
  };
  return world(t, extra).then((w) => ({ w, sessions, moves, faults }));
};

test("a named read-only job's chat is moved to the project folder before its checkout is deleted, so a follow-up has a directory", async (t) => {
  const { w, sessions, moves } = await chatWorld(t);
  const parent = await repo(w, "project");
  const job = await namedReadOnlyJob(w, sessions, parent);
  assert.equal(await exists(job.executionDirectory), true);
  await w.delivery.afterJobEnded(job);
  assert.deepEqual(moves, [[job.childSessionID, parent]]);
  assert.equal(sessions.get(job.childSessionID), parent, "the chat now sits in the project folder");
  assert.equal(await exists(sessions.get(job.childSessionID)), true, "a follow-up in the ended chat has a directory to work in");
  assert.equal(await exists(job.executionDirectory), false, "and the temporary checkout is gone");
});

test("a checkout stays while its chat can't be moved off it, and goes on a later pass once it can", async (t) => {
  const { w, sessions, moves, faults } = await chatWorld(t);
  const parent = await repo(w, "project");
  const job = await namedReadOnlyJob(w, sessions, parent);
  faults.move = new Error("opencode is restarting");
  await w.delivery.afterJobEnded(job);
  assert.equal(await exists(job.executionDirectory), true, "never deleted under a chat that still works there");
  assert.equal(sessions.get(job.childSessionID), job.executionDirectory);
  assert.match(w.warnings.join("\n"), /couldn't remove a finished job's checkout/);
  faults.move = null;
  await w.delivery.maintain();
  assert.equal(sessions.get(job.childSessionID), parent);
  assert.equal(await exists(job.executionDirectory), false);
  assert.equal(moves.length, 1);
});

test("a chat already working somewhere else isn't moved when its job's checkout goes", async (t) => {
  const { w, sessions, moves } = await chatWorld(t);
  const parent = await repo(w, "project");
  const job = await namedReadOnlyJob(w, sessions, parent);
  sessions.set(job.childSessionID, "/somewhere/the/user/moved/it");
  await w.delivery.afterJobEnded(job);
  assert.deepEqual(moves, []);
  assert.equal(await exists(job.executionDirectory), false);
});

const DAY = 24 * 60 * 60 * 1000;
// A pin whose work ended long ago, on a request with nothing going.
async function oldPin(w, dir) {
  w.classify();
  const pin = await savedVersion(w, dir, "old-job");
  w.delivery.journal.put("job", "old-job", { tracking: { request: pin.request } });
  w.delivery.journal.put("terminal", "old-job", { at: 1, complete: true });
  return pin;
}

test("a launch reserved while a retention pass is deciding keeps the pin it names", async (t) => {
  const w = await world(t);
  const dir = await repo(w, "project");
  const { snapshot, version } = await oldPin(w, dir);
  const call = launchNaming(w, version, "late-call");
  let reply;
  const real = w.delivery.snapshots.prune;
  w.delivery.snapshots.prune = (opts) => { const pass = real(opts); reply = w.delivery.dispatch({ tool: "agent_handoff", input: call.input, launch: call.launch }); return pass; };
  await w.delivery.maintain();
  const result = await reply;
  assert.equal(result.status, "started", JSON.stringify(result));
  assert.equal(await git(dir, ["rev-parse", "--verify", snapshot.ref]), snapshot.commitSha, "the pin is still there");
  assert.equal(w.delivery.journal.get("snapshot", "old-job").pruned, undefined);
  assert.equal(await git(call.seen.checkout.directory, ["rev-parse", "HEAD"]), snapshot.commitSha, "and the launch started from exactly that version");
});

test("a launch naming a pruned code version is refused with the reason; it never starts the work somewhere else", async (t) => {
  const w = await world(t);
  const dir = await repo(w, "project");
  const { version } = await oldPin(w, dir);
  await w.delivery.maintain();
  assert.equal(w.delivery.journal.get("snapshot", "old-job").pruned, true);
  const call = launchNaming(w, version, "after-prune");
  const result = await w.delivery.dispatch({ tool: "agent_handoff", input: call.input, launch: call.launch });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.launchState, "never_started");
  assert.match(result.error, /code version.*pruned/i);
  assert.equal(call.seen.launched, undefined, "nothing was launched, tracked or not");
});

test("boot and the housekeeping pass leave an older snapshot directory exactly where it is, and its receipt keeps working", async (t) => {
  const w = await world(t);
  const dir = await repo(w, "project");
  const legacyDir = join(w.root, "snapshots", "legacy-old");
  await mkdir(join(w.root, "snapshots"), { recursive: true });
  await git(dir, ["worktree", "add", "-q", "--detach", legacyDir, "HEAD"]);
  await writeFile(join(legacyDir, "scratch.txt"), "work in a directory that doubled as a session folder");
  const receipt = { commitSha: await git(legacyDir, ["rev-parse", "HEAD"]), treeSha: await git(legacyDir, ["rev-parse", "HEAD^{tree}"]), dirty: false, snapshotReceiptId: "snapshot_legacy-old", directory: legacyDir };
  w.delivery.journal.put("snapshot", "legacy-old", receipt);
  w.delivery.journal.put("job", "legacy-old", { tracking: { request: { requestId: "r-done" } } });
  w.delivery.journal.put("terminal", "legacy-old", { at: 1, complete: true });
  const before = { head: await git(legacyDir, ["rev-parse", "HEAD"]), status: await git(legacyDir, ["status", "--porcelain", "--untracked-files=all"]), worktrees: await git(dir, ["worktree", "list", "--porcelain"]) };
  await w.delivery.maintain();
  await w.delivery.maintain();
  assert.equal(await readFile(join(legacyDir, "scratch.txt"), "utf8"), "work in a directory that doubled as a session folder");
  assert.deepEqual({ head: await git(legacyDir, ["rev-parse", "HEAD"]), status: await git(legacyDir, ["status", "--porcelain", "--untracked-files=all"]), worktrees: await git(dir, ["worktree", "list", "--porcelain"]) }, before);
  assert.deepEqual(w.delivery.journal.get("snapshot", "legacy-old"), receipt, "the receipt still names its directory");
  assert.equal(w.delivery.journal.get("migration", "snapshot-pins"), null, "nothing recorded a migration");
  assert.equal(await git(dir, ["for-each-ref", "refs/manta/snapshots/"]), "", "and nothing was pinned for it");
});

test("while an operation is still waiting to bind to a request, no request counts as settled and nothing is pruned", async (t) => {
  const w = await world(t);
  const dir = await repo(w, "project");
  const { request } = await oldPin(w, dir);
  assert.equal(w.delivery.journal.requestSettled(request.requestId), true);
  w.store.reserveHuman({ sessionId: "lead", messageId: "unsorted", text: "one more thing", createdAt: 10 }); // delivered, not classified yet
  w.store.delivered({ sessionId: "lead", messageId: "unsorted", origin: "user" });
  const waiting = w.store.reserveOperation({ sessionId: "lead", messageId: "assistant", callId: "unbound", agent: "dev", source: { userMessageId: "unsorted", start: 0, end: 3, quote: "one" }, inputEvidenceIds: [], intent: { tool: "agent_handoff", input: {} } });
  assert.equal(waiting.status, "pending_binding", "the fixture really made an unbound operation");
  assert.equal(w.delivery.journal.requestSettled(request.requestId), false);
  await w.delivery.maintain();
  assert.equal(w.delivery.journal.get("snapshot", "old-job").pruned, undefined);
});

// ---- "Run again" on a failed task a conversation handed over: the same hand-off again, started for the person ----

/** The job receipt `jobPrepared` writes for an operation's run; the run then ends. Returns the job's id. */
function receiptOf(w, operationId) {
  const jobId = w.store.resolvePending(operationId).jobId;
  w.delivery.journal.put("job", jobId, { jobId, tracking: { operationId } });
  w.store.transitionOperation(operationId, "terminal");
  return jobId;
}

/** A tracked hand-off (named a model and a project) that ran (its job receipt is written, as `jobPrepared` does) and then failed. */
async function failedHandoff(t) {
  const w = await world(t); w.classify();
  const seen = [];
  const launch = async (input) => { seen.push({ input, ticket: currentRequestLaunch() ?? null, untracked: currentUntrackedLaunch() ?? null }); currentRequestLaunch()?.beginLaunch(); return { ok: true, jobId: "job_again", agentName: "Dev" }; };
  const body = call(w, { ...w.args, model: "openai/gpt-6-sol", project: "other-0123456789" }, "original-call");
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: body, launch });
  const jobId = receiptOf(w, first.operationId);
  seen.length = 0;
  return { w, first, jobId, launch, seen, body };
}

test("Run again starts the stored hand-off again, as a new tracked run on the same request: the original brief, agent and project, on the task named, with a call id of its own", async (t) => {
  const { w, first, jobId, launch, seen, body } = await failedHandoff(t);
  assert.equal(w.delivery.canRedispatch(jobId), true);
  const again = await w.delivery.redispatch({ jobId, item: "#7", launch });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.status, "started");
  assert.notEqual(again.operationId, first.operationId, "a new operation, as any hand-off makes");
  assert.deepEqual(again.request, first.request, "on the request the first run belongs to");
  assert.equal(seen.length, 1);
  const { input, ticket } = seen[0];
  assert.deepEqual([input.brief, input.agent, input.title, input.project, input.model, input.sessionID], ["Implement both directions", "dev", "Sort table", "other-0123456789", "openai/gpt-6-sol", "lead"]);
  assert.equal(input.item, "#7");
  assert.equal(input.continueJob, undefined, "a fresh run, not a round of the old one");
  assert.deepEqual([input.inputEvidenceIds, input.resumeOperationId, input.topic, input.base], [undefined, undefined, undefined, undefined]);
  assert.notEqual(input.callID, body.callID);
  assert.notEqual(input.messageID, body.messageID);
  assert.equal(ticket.tool, "agent_handoff", "launched through the tracked path: the operation's reservation is armed");
  assert.deepEqual(ticket.verified, w.delivery.journal.get("dispatch", JSON.stringify([body.sessionID, body.messageID, body.callID])).verified, "under the original call's own proof");
  assert.equal(w.store.readList({ sessionId: "lead" }).requests[0].attempts.count, 2);
});

test("Run again is refused, and nothing is launched, when the run's brief is not kept: no job receipt, or a fix round of an earlier task", async (t) => {
  const { w, jobId, launch, seen } = await failedHandoff(t);
  await assert.rejects(w.delivery.redispatch({ jobId: "job_unknown", item: "#7", launch }), { code: "not_found" });
  assert.equal(w.delivery.canRedispatch("job_unknown"), false);
  // a fix round continues its task's branch: its words alone are not the task
  const fixArgs = { ...w.args, continueJob: "job_old" };
  const round = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, fixArgs, "fix"), launch });
  assert.equal(round.ok, true, JSON.stringify(round));
  const roundJob = receiptOf(w, round.operationId);
  assert.equal(w.delivery.canRedispatch(roundJob), false);
  await assert.rejects(w.delivery.redispatch({ jobId: roundJob, item: "#7", launch }), { code: "not_found" });
  assert.equal(w.delivery.canRedispatch(jobId), true, "the plain hand-off still can");
  assert.equal(seen.length, 1, "only the fix round's own launch ran: Run again launched nothing");
});

test("Run again still starts the work, untracked, when tracking was turned off since: the original call's proof stands in for the live call it no longer has", async (t) => {
  const { w, jobId, launch, seen } = await failedHandoff(t);
  w.store.enroll({ sessionId: "lead", projectSlug: "pilot-1234567890", enabled: false });
  const again = await w.delivery.redispatch({ jobId, item: "#7", launch });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].untracked?.resumed?.tool, "agent_handoff", "the launch path is handed a proof for exactly this input");
  assert.equal(seen[0].untracked.resumed.input.callID, seen[0].input.callID);
  assert.equal(seen[0].untracked.resumed.verified.callerAgent, "build");
});

test("Run again starts from the task's own words, not from the evidence the first run was given: a code version it named would pin the old checkout, a fresh branch must not", async (t) => {
  const w = await world(t); w.classify();
  const seen = [];
  const launch = async (input) => { seen.push(input); currentRequestLaunch()?.beginLaunch(); return { ok: true }; };
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch });
  w.store.transitionOperation(first.operationId, "terminal");
  const note = w.store.recordEvidence({ request: first.request, requestRevision: 1, sourceKey: "support", kind: "report", summary: "Fix required", payload: { text: "descending is ascending", label: "needs a fix" }, observedAt: 10 });
  const withEvidence = call(w, { ...w.args, inputEvidenceIds: [note.id] }, "with-evidence");
  const second = await w.delivery.dispatch({ tool: "agent_handoff", input: withEvidence, launch });
  assert.equal(second.ok, true, JSON.stringify(second));
  const jobId = receiptOf(w, second.operationId);
  seen.length = 0;
  const again = await w.delivery.redispatch({ jobId, item: "#7", launch });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(seen[0].inputEvidenceIds, undefined);
});

// ---- Resume: another round of a tracked failed task is tracked on an attempt of its own ----

/** A tracked job that ran in a real worktree and failed (its end recorded), and the delegate world holding its record: the round is then continued by the real `continueJob`. */
async function failedTrackedTask(t, { requestDelivery } = {}) {
  const w = await world(t); w.classify();
  const dir = await repo(w, "project");
  const wt = join(w.root, "wt");
  await git(dir, ["worktree", "add", "-q", "-b", "job/fix", wt]);
  const { job } = await trackedJob(w, wt, "resume-original");
  const failed = failedTask({ id: job.id, childSessionID: job.childSessionID, worktree: wt, executionDirectory: wt, branch: "job/fix", parentDirectory: dir, requestTracking: job.requestTracking, launch: { ...job.launch, model: { providerID: "anthropic", modelID: "claude-haiku-4-5" } } });
  await w.delivery.afterJobEnded(failed);
  const rw = roundWorld({}, { jobs: [failed], folders: [wt], sessionDirectory: wt, extra: { requestDelivery: requestDelivery ?? w.delivery } });
  const resume = () => continueJob(failed.id, { prompt: "Pick up where you left off", sessionID: failed.parentSessionID, requestedBy: "manta" }, rw.deps);
  const attemptOf = (id) => w.store.trackerHandle().get("SELECT * FROM attempt WHERE id=?", id);
  return { w, wt, failed, rw, resume, attemptOf, roundOf: () => rw.jobs.find((j) => j.continues === failed.id) };
}

test("a round of a tracked failed task is tracked on its own attempt of the same request: same session and worktree, a job receipt, and what it commits is captured when it ends", async (t) => {
  const { w, wt, failed, resume, attemptOf, roundOf } = await failedTrackedTask(t);
  assert.equal(w.store.resolvePending(failed.requestTracking.operationId).status, "terminal", "the failed run's own operation is over");
  const res = await resume();
  assert.equal(res.ok, true, JSON.stringify(res));
  const round = roundOf();
  assert.equal(round.childSessionID, failed.childSessionID, "the same session");
  assert.deepEqual([round.requestTracking.request, round.requestTracking.requestRevision], [failed.requestTracking.request, failed.requestTracking.requestRevision], "on the same request");
  assert.notEqual(round.requestTracking.operationId, failed.requestTracking.operationId, "a new operation");
  assert.notEqual(round.requestTracking.attemptId, failed.requestTracking.attemptId, "a new attempt");
  assert.deepEqual(round.requestTracking.inputEvidenceIds, []);
  const op = w.store.resolvePending(round.requestTracking.operationId);
  assert.deepEqual([op.status, op.jobId, op.childSessionId], ["started", round.id, failed.childSessionID]);
  assert.equal(attemptOf(round.requestTracking.attemptId).session_id, failed.childSessionID, "the new attempt holds the session, so its reports scope to it");
  assert.match(attemptOf(failed.requestTracking.attemptId).session_id, /~ended:/, "the failed run's attempt gave it up (a session has one attempt)");
  const receipt = w.delivery.journal.get("job", round.id);
  assert.deepEqual([receipt.childSessionId, receipt.tracking.attemptId, receipt.directory], [failed.childSessionID, round.requestTracking.attemptId, wt], "a job receipt: where the round started from");
  assert.equal(round.requestCheckout, undefined, "the checkout the earlier run was pinned to is not this round's start");
  // the round commits and ends: what it committed is recorded, and the operation is over
  await commit(wt, "round.txt", "after the resume\n");
  await w.delivery.afterJobEnded({ ...round, status: "done" });
  assert.deepEqual(w.delivery.journal.get("terminal", round.id).complete, true);
  assert.equal(w.store.resolvePending(round.requestTracking.operationId).status, "terminal");
  assert.equal(kindsOf(w).filter((k) => k === "code-version").length, 1, "the round's commit is a code version of the request");
  assert.equal(kindsOf(w).filter((k) => k === "work-ended").length, 2, "and each run has its own end");
});

test("a round that never starts gives the session's attempt back; one that can't be recorded on its request runs untracked; an untracked task or tracking turned off stays untracked", async (t) => {
  // recording the round fails: untracked, the earlier attempt has the session again, no leftover operation
  const failing = await failedTrackedTask(t, { requestDelivery: null });
  const original = failing.failed.requestTracking;
  const broken = { ...failing.w.delivery, jobPrepared: async () => { throw new Error("recording refused"); } };
  failing.rw.deps.requestDelivery = broken;
  const res = await failing.resume();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(failing.roundOf().requestTracking, undefined, "the round runs untracked");
  assert.equal(failing.attemptOf(original.attemptId).session_id, failing.failed.childSessionID, "the earlier attempt has the session back");
  assert.equal(failing.w.store.trackerHandle().get("SELECT COUNT(*) AS n FROM operation WHERE job_id=?", failing.roundOf().id).n, 0, "no operation was left for the round");
  // tracking turned off after the first run: nothing to attach to
  const off = await failedTrackedTask(t);
  off.w.store.enroll({ sessionId: "lead", projectSlug: "pilot-1234567890", enabled: false });
  assert.equal((await off.resume()).ok, true);
  assert.equal(off.roundOf().requestTracking, undefined);
  // a task that was never tracked
  const plain = roundWorld({}, { extra: { requestDelivery: off.w.delivery, configGet: async () => ({ defaultModel: { providerID: "anthropic", modelID: "claude-haiku-4-5" } }) } });
  assert.equal((await continueJob("fail0001", { prompt: "go on", sessionID: plain.jobs[0].parentSessionID, requestedBy: "manta" }, plain.deps)).ok, true);
  assert.equal(plain.jobs.find((j) => j.continues === "fail0001").requestTracking, undefined);
});

test("undoing a round that was already prepared gives everything back: its receipt, the session's binding to the earlier attempt and the attempt's session", async (t) => {
  const { w, failed, resume, attemptOf, roundOf } = await failedTrackedTask(t);
  const before = w.delivery.journal.get("session-binding", failed.childSessionID);
  assert.equal((await resume()).ok, true);
  const round = roundOf();
  assert.equal(w.delivery.journal.get("session-binding", failed.childSessionID).attemptId, round.requestTracking.attemptId, "the session is bound to the round's attempt");
  assert.equal(w.delivery.releaseRound(round.requestTracking.operationId), true);
  assert.equal(w.delivery.releaseRound(round.requestTracking.operationId), false, "idempotent");
  assert.equal(w.delivery.journal.get("job", round.id), null);
  assert.deepEqual(w.delivery.journal.get("session-binding", failed.childSessionID), before);
  assert.equal(attemptOf(failed.requestTracking.attemptId).session_id, failed.childSessionID);
  assert.equal(w.store.trackerHandle().get("SELECT COUNT(*) AS n FROM attempt WHERE id=?", round.requestTracking.attemptId).n, 0);
});

test("a round whose record can't be saved gives its reservation back: no operation left started, the session's attempt and binding as they were", async (t) => {
  const { w, failed, rw, resume, attemptOf } = await failedTrackedTask(t);
  const binding = w.delivery.journal.get("session-binding", failed.childSessionID);
  rw.deps.save = async () => { throw new Error("disk full"); };
  await assert.rejects(resume(), /disk full/);
  assert.equal(w.store.trackerHandle().get("SELECT COUNT(*) AS n FROM operation WHERE status='started'").n, 0, "no operation of the round is left started");
  assert.equal(attemptOf(failed.requestTracking.attemptId).session_id, failed.childSessionID, "the earlier attempt has the session back");
  assert.deepEqual(w.delivery.journal.get("session-binding", failed.childSessionID), binding, "and its binding");
  assert.equal(w.delivery.journal.rows("round").length, 0);
});

// ---- one operation's record is read by key, never by parsing every launch ever made
/** Kinds whose whole history was read from here on. */
function fullReads(w) {
  const journal = w.delivery.journal, rows = journal.rows.bind(journal), seen = [];
  journal.rows = (kind) => { seen.push(kind); return rows(kind); };
  return seen;
}
/** A started tracked launch, its job's tracking, and the `resume` record of a later attempt of that job. */
async function startedAndResumed(w) {
  const journal = w.delivery.journal;
  let tracking;
  const first = await w.delivery.dispatch({ tool: "agent_handoff", input: w.body, launch: async () => { tracking = currentRequestLaunch().requestTracking; currentRequestLaunch().beginLaunch(); return { ok: true }; } });
  assert.equal(first.status, "started");
  const job = { id: "resumed", attempt: 2, childSessionID: first.childSessionId, completionMessageId: "msg_done", requestTracking: tracking };
  return { first, tracking, job, resume: () => journal.reserveResume(job) };
}

test("an operation's record: a launch is found by key, a resume record among the resumes, an unknown operation in neither", async (t) => {
  const w = await world(t); w.classify();
  const { first, resume } = await startedAndResumed(w);
  const resumed = resume();
  const journal = w.delivery.journal, seen = fullReads(w);
  assert.equal(journal.recordOfOperation("dispatch", first.operationId).operationId, first.operationId);
  assert.equal(journal.recordOfOperation("resume", resumed.operationId).jobId, "resumed");
  assert.equal(journal.recordOfOperation("dispatch", resumed.operationId), null, "a resume's operation has no dispatch record");
  assert.equal(journal.recordOfOperation("resume", first.operationId), null);
  assert.equal(journal.recordOfOperation("dispatch", "op_unknown"), null);
  assert.equal(journal.recordOfOperation("resume", "op_unknown"), null);
  assert.deepEqual([...new Set(seen)], ["resume"]);
});

test("a retry by operation id reads that operation's record only: found, unknown, another conversation's, a resume's", async (t) => {
  const w = await world(t); w.classify();
  const { first, resume } = await startedAndResumed(w);
  const resumed = resume();
  const seen = fullReads(w), c = counter();
  const retry = (operationId, id) => w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, resumeOperationId: operationId }, id), launch: trackedLaunch(c) });
  assert.equal((await retry(first.operationId, "found")).operationId, first.operationId);
  await assert.rejects(retry("op_unknown", "unknown"), { code: "not_found" });
  await assert.rejects(retry({ id: first.operationId }, "not-a-string"), { code: "not_found" });
  await assert.rejects(retry(resumed.operationId, "resume"), { code: "not_found" });
  await assert.rejects(w.delivery.dispatch({ tool: "agent_handoff", input: { ...call(w, { ...w.args, resumeOperationId: first.operationId }, "foreign"), sessionID: "stranger" }, launch: trackedLaunch(c) }), { code: "not_found" });
  assert.equal(c.inputs.length, 0);
  assert.equal(seen.includes("dispatch"), false, seen.join());
});

test("a job's preparation finds its launch or resume record without reading every launch", async (t) => {
  const w = await world(t); w.classify();
  const directory = await repo(w);
  const { first, tracking, resume } = await startedAndResumed(w);
  const seen = fullReads(w);
  const jobOf = (operationId, requestTracking) => {
    const op = w.store.resolvePending(operationId);
    return { id: op.jobId, childSessionID: op.childSessionId, launch: { messageId: op.launchMessageId }, executionDirectory: directory, parentDirectory: directory, requestTracking };
  };
  await w.delivery.jobPrepared(jobOf(first.operationId, tracking));
  await assert.rejects(w.delivery.jobPrepared(jobOf(first.operationId, { ...tracking, operationId: "op_unknown" })), { code: "NOT_BOUND" });
  assert.equal(seen.includes("dispatch"), false, seen.join());
  const resumed = resume();
  const resumedJob = jobOf(resumed.operationId, resumed.requestTracking);
  await w.delivery.jobPrepared(resumedJob);
  assert.equal(w.delivery.journal.get("job", resumedJob.id).tracking.operationId, resumed.operationId);
  assert.equal(seen.includes("dispatch"), false, seen.join());
});

test("a continued task's earlier record is found among launches and resumes, and only when there is one", async (t) => {
  const jobs = [];
  const w = await world(t, { readJobs: async () => jobs }); w.classify();
  const { first, tracking, resume } = await startedAndResumed(w);
  const resumed = resume();
  const old = (id, operationId) => jobs.push({ id, parentSessionID: "lead", status: "done", requestTracking: { ...tracking, operationId } });
  old("launched", first.operationId); old("again", resumed.operationId); old("unknown", "op_unknown");
  const seen = fullReads(w);
  const continued = async (continueJob) => {
    const next = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, { ...w.args, continueJob }, `continue-${continueJob}`), launch: trackedLaunch(counter()) });
    const db = new DatabaseSync(join(w.root, "state.sqlite"));
    try { return JSON.parse(db.prepare("SELECT intent FROM operation WHERE id=?").get(next.operationId).intent).continuationOperationId; } finally { db.close(); }
  };
  assert.equal(await continued("launched"), first.operationId);
  assert.equal(await continued("again"), resumed.operationId);
  assert.equal(await continued("unknown"), undefined);
  assert.equal(seen.includes("dispatch"), false, seen.join());
});

test("a queued or unconfirmed receipt is replaced on the operation's own record, launch or resume, without reading every launch", async (t) => {
  const w = await world(t); w.classify();
  const { resume } = await startedAndResumed(w);
  const journal = w.delivery.journal;
  const queued = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, w.args, "queued"), launch: async () => { currentRequestLaunch().beginLaunch(); return { ok: true, queued: true }; } });
  const resumed = resume();
  w.store.transitionOperation(resumed.operationId, "launching");
  journal.put("resume", resumed.key, { ...resumed, reply: { ok: true, status: "queued", operationId: resumed.operationId } });
  const seen = fullReads(w);
  w.delivery.queuedStarted(queued.operationId);
  w.delivery.queuedStarted(resumed.operationId);
  assert.equal(journal.recordOfOperation("dispatch", queued.operationId).reply.status, "started");
  assert.equal(journal.recordOfOperation("resume", resumed.operationId).reply.status, "started");

  const lost = await w.delivery.dispatch({ tool: "agent_handoff", input: call(w, w.args, "lost"), launch: async () => { currentRequestLaunch().beginLaunch(); return { ok: false }; } });
  assert.equal(lost.code, "START_UNKNOWN");
  w.delivery.abandonReservation(lost.operationId, "gone");
  assert.equal(journal.recordOfOperation("dispatch", lost.operationId).reply.code, "never_started");
  assert.equal(seen.includes("dispatch"), false, seen.join());
});

test("the open launches are read through their partial index, and only the open ones come back", async (t) => {
  const w = await world(t);
  const journal = w.delivery.journal;
  journal.put("dispatch", "replied", { operationId: "a", reply: { ok: true } });
  journal.put("dispatch", "silent", { operationId: "b" });
  journal.put("resume", "silent", { operationId: "c" });
  journal.put("dispatch", "unconfirmed", { operationId: "d", reply: { code: "START_UNKNOWN" } });
  assert.deepEqual(journal.openLaunches("dispatch").map((r) => r.operationId), ["b", "d"]);
  journal.put("dispatch", "silent", { operationId: "b", reply: { ok: true } });
  assert.deepEqual(journal.openLaunches("dispatch").map((r) => r.operationId), ["d"]);
  const db = new DatabaseSync(join(w.root, "state.sqlite"));
  t.after(() => db.close());
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${OPEN_LAUNCHES_SQL}`).all("dispatch").map((r) => r.detail).join("; ");
  assert.match(plan, /USING INDEX request_delivery_open \(kind=\?\)/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
});
