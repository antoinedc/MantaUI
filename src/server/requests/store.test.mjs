import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { RequestError } from "./errors.mjs";
import { copyStoreBeforeV3 } from "./schema3.mjs";

const PROJECT = "pilot-0123456789";

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-requests-"));
  const path = join(dir, "requests", "state.sqlite");
  const w = { now: 1_000, commits: 0, path };
  const make = () => createRequestStore({ path, now: () => w.now, onCommit: () => w.commits++ });
  let store = make();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  w.reopen = () => { store.close(); store = make(); return store; };
  w.store = store;
  return w;
}
function human(s, messageId, text, sessionId = "lead") {
  s.reserveHuman({ sessionId, messageId, text, createdAt: 1_000 });
  s.delivered({ sessionId, messageId, origin: "user" });
  const [i] = s.classify({ sessionId, messageId, intents: [{ kind: "new", title: text, span: { start: 0, end: text.length, quote: text } }] });
  return { ref: { projectSlug: PROJECT, requestId: i.requestId }, source: { userMessageId: messageId, start: 0, end: text.length, quote: text } };
}
function reserve(s, h, agent = "dev", inputs = [], callId = "call-1") {
  return s.reserveOperation({ sessionId: "lead", messageId: "assistant-1", callId, agent, source: h.source, inputEvidenceIds: inputs, intent: { brief: "Use the selected source" } });
}

test("clarification selectors cannot cross enrollment, resolve twice, or lose the original source binding", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const mockup = human(s, "mockup", "Build an interactive mockup"), csv = human(s, "csv", "Export a CSV");
  const ambiguous = "Make it sort totals first", clarification = "The mockup, not the CSV";
  const save = (id, text, sessionId = "lead") => { s.reserveHuman({ sessionId, messageId: id, text, createdAt: 1000 }); s.delivered({ sessionId, messageId: id, origin: "user" }); };
  const span = (text) => ({ start: 0, end: text.length, quote: text });
  save("ambiguous", ambiguous);
  const [unresolved] = s.classify({ sessionId: "lead", messageId: "ambiguous", intents: [{ kind: "uncertain", span: span(ambiguous) }] });
  assert.ok(unresolved.intakeId);
  const intent = { kind: "revise", title: "Sort mockup totals", requestId: mockup.ref.requestId, span: span(clarification), resolvesIntakeId: unresolved.intakeId };
  s.enroll({ sessionId: "foreign", projectSlug: PROJECT, enabled: true }); save("foreign-clarification", clarification, "foreign");
  assert.throws(() => s.classify({ sessionId: "foreign", messageId: "foreign-clarification", intents: [{ ...intent, kind: "new", requestId: null }] }), { code: "not_found" });
  save("clarifier", clarification);
  const accepted = s.classify({ sessionId: "lead", messageId: "clarifier", intents: [intent] });
  assert.equal(accepted[0].requestRevision, 2);
  assert.deepEqual(s.classify({ sessionId: "lead", messageId: "clarifier", intents: [intent] }), accepted, "exact replay cannot increment revision");
  assert.equal(s.readDetail(csv.ref).request.requestRevision, 1);
  const bound = s.reserveOperation({ sessionId: "lead", messageId: "assistant-clarified", callId: "clarified-call", agent: "dev", source: { userMessageId: "ambiguous", ...span(ambiguous) }, intent: {} });
  assert.equal(bound.request.requestId, mockup.ref.requestId);
  assert.equal(bound.requestRevision, 2);
  const child = s.context({ sessionId: bound.childSessionId });
  assert.ok(child.delivered.some((source) => source.userMessageId === "ambiguous"));
  assert.ok(child.delivered.some((source) => source.userMessageId === "clarifier"));
  assert.ok(!JSON.stringify(child).includes(csv.ref.requestId));
  save("duplicate-clarifier", clarification);
  assert.throws(() => s.classify({ sessionId: "lead", messageId: "duplicate-clarifier", intents: [intent] }), { code: "SOURCE_CONFLICT" });
  assert.equal(s.readDetail(mockup.ref).request.requestRevision, 2);
  assert.equal(s.pendingClarifications("lead").length, 0);
  const newAmbiguous = "Build the additional thing", newClarifier = "By additional thing I mean an onboarding guide";
  save("new-ambiguous", newAmbiguous);
  const [unassigned] = s.classify({ sessionId: "lead", messageId: "new-ambiguous", intents: [{ kind: "uncertain", span: span(newAmbiguous) }] });
  save("new-clarifier", newClarifier);
  const [created] = s.classify({ sessionId: "lead", messageId: "new-clarifier", intents: [{ kind: "new", title: "Onboarding guide", span: span(newClarifier), resolvesIntakeId: unassigned.intakeId }] });
  assert.equal(created.requestRevision, 1);
  assert.notEqual(created.requestId, mockup.ref.requestId);
  assert.notEqual(created.requestId, csv.ref.requestId);
  assert.equal(s.readList({ sessionId: "lead" }).requests.length, 3);
  assert.ok(s.sourceSpans({ projectSlug: PROJECT, requestId: created.requestId }, 1).some((source) => source.userMessageId === "new-ambiguous"));
});

test("an older v1 uncertain checkpoint gains one durable clarification selector without rewriting accepted source output", (t) => {
  const w = world(t), s = w.store, text = "Make it sort totals first";
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  s.reserveHuman({ sessionId: "lead", messageId: "legacy-human", text, createdAt: 1000 }); s.delivered({ sessionId: "lead", messageId: "legacy-human", origin: "user" });
  s.classify({ sessionId: "lead", messageId: "legacy-human", intents: [{ kind: "uncertain", span: { start: 0, end: text.length, quote: text } }] });
  s.close();
  const d = new DatabaseSync(w.path);
  d.exec("UPDATE source SET classification=json_remove(classification,'$[0].intakeId'); DROP TABLE request_clarification;");
  const before = d.prepare("SELECT classification,classification_hash FROM source WHERE message_id='legacy-human'").get(); d.close();
  const migrated = w.reopen(), first = migrated.pendingClarifications("lead");
  assert.equal(first.length, 1);
  assert.ok(first[0].intakeId);
  assert.equal(first[0].sourceSpan.quote, text);
  assert.equal(migrated.context({ sessionId: "lead" }).delivered[0].classification, "uncertain");
  const reopened = w.reopen();
  assert.equal(reopened.pendingClarifications("lead")[0].intakeId, first[0].intakeId);
  const check = new DatabaseSync(w.path);
  try { assert.deepEqual(check.prepare("SELECT classification,classification_hash FROM source WHERE message_id='legacy-human'").get(), before); } finally { check.close(); }
});

test("a resumed lead reads the same issued source, operation and attempt IDs without human ID input", (t) => {
  const w = world(t), s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table");
  const op = reserve(s, h);
  s.successor("lead", "resumed-lead");
  const reopened = w.reopen();
  const context = reopened.context?.({ sessionId: "resumed-lead" }) ?? null;
  assert.ok(context, "durable scoped context must be readable after reconnect");
  assert.equal(context.requests[0].request.requestId, h.ref.requestId);
  assert.deepEqual(context.requests[0].sourceSpans, [h.source]);
  assert.equal(context.operations[0].operationId, op.operationId);
  assert.equal(context.eligible.attempts[0].attemptId, op.attemptId);
  assert.equal(context.eligible.attempts[0].request.requestId, h.ref.requestId);
});

function evidence(s, h, op, kind, sourceKey, payload = {}) {
  return s.recordEvidence({ request: h.ref, requestRevision: 1, attemptId: op.attemptId, kind, sourceKey, summary: `${kind} observed`, payload, observedAt: 1_000 });
}

test("child context serializes only owned slices of a shared human message with original offsets", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const text = "Make the mockup. Export PRIVATE-SIBLING CSV";
  s.reserveHuman({ sessionId: "lead", messageId: "shared", text, createdAt: 1000 });
  s.delivered({ sessionId: "lead", messageId: "shared", origin: "user" });
  const a = { start: 0, end: 16, quote: "Make the mockup." }, b = { start: 17, end: text.length, quote: text.slice(17) };
  s.classify({ sessionId: "lead", messageId: "shared", intents: [{ kind: "new", title: "Mockup", span: a }, { kind: "new", title: "CSV", span: b }] });
  const op = reserve(s, { source: { userMessageId: "shared", ...b } });
  const child = s.context({ sessionId: op.childSessionId });
  assert.equal(child.delivered[0].text, b.quote);
  assert.deepEqual(child.delivered[0].spans[0], { ...b, userMessageId: "shared", request: op.request, requestRevision: 1 });
  assert.equal(JSON.stringify(child).includes(a.quote), false);
});

test("a bound child cannot read a sibling request's evidence, IDs, sources or attempts", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const a = human(s, "human-a", "Make the mockup"), b = human(s, "human-b", "Export the CSV");
  const opA = reserve(s, a), opB = reserve(s, b, "dev", [], "call-b");
  const evA = evidence(s, a, opA, "code-version", "rev-a", { treeSha: "a".repeat(40) });
  const evB = evidence(s, b, opB, "report", "report-b", { text: "Alpha has two rows" });
  const context = s.context({ sessionId: opA.childSessionId });
  assert.deepEqual(context.requests.map((r) => r.request.requestId), [a.ref.requestId]);
  assert.deepEqual(context.delivered.map((r) => r.userMessageId), ["human-a"]);
  assert.deepEqual(context.eligible.evidence.map((r) => r.id), [evA.id]);
  assert.ok(!JSON.stringify(context).includes(evB.id));
  assert.ok(!JSON.stringify(context).includes(opB.attemptId));
  assert.ok(!JSON.stringify(context).includes(b.ref.requestId));
  assert.throws(() => s.scopedEvidence({ sessionId: opA.childSessionId, request: b.ref, requestRevision: 1, ids: [evB.id] }), { code: "not_found" });
});

test("a report is visible to later work only through its explicit inputs, whatever the agents are called", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table");
  const first = reserve(s, h, "agent-one");
  const version = evidence(s, h, first, "code-version", "c1", { treeSha: "1".repeat(40) });
  const second = reserve(s, h, "agent-two", [version.id], "second");
  const report = evidence(s, h, second, "report", "report-1", { text: "Descending sort is ascending", label: "LGTM?", codeVersionId: version.id, refersTo: [] });
  const third = reserve(s, h, "agent-three", [version.id], "third");
  const unrelated = evidence(s, h, third, "report", "report-2", { text: "Something else", codeVersionId: version.id, refersTo: [] });
  const fourth = reserve(s, h, "agent-four", [report.id], "fourth");
  const context = s.context({ sessionId: fourth.childSessionId });
  assert.deepEqual(new Set(context.eligible.evidence.map((r) => r.id)), new Set([report.id, version.id]));
  assert.ok(!JSON.stringify(context).includes(unrelated.id));
  assert.throws(() => s.scopedEvidence({ sessionId: fourth.childSessionId, request: h.ref, requestRevision: 1, ids: [unrelated.id] }), { code: "not_found" });
});

test("an old child retains its own ask revision and cannot learn the revised source", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Make the mockup"), op = reserve(s, h);
  const text = "Revise only the mockup";
  s.reserveHuman({ sessionId: "lead", messageId: "human-2", text, createdAt: 2_000 });
  s.delivered({ sessionId: "lead", messageId: "human-2", origin: "user" });
  s.classify({ sessionId: "lead", messageId: "human-2", intents: [{ kind: "revise", requestId: h.ref.requestId, title: "Revised mockup", span: { start: 0, end: text.length, quote: text } }] });
  const context = s.context({ sessionId: op.childSessionId });
  assert.equal(context.requests[0].requestRevision, 1);
  assert.deepEqual(context.requests[0].sourceSpans, [h.source]);
  assert.ok(!JSON.stringify(context).includes("human-2"));
  assert.equal(s.detail(h.ref).request.requestRevision, 2);
});

function finish(s, op) {
  s.transitionOperation(op.operationId, "launching");
  s.transitionOperation(op.operationId, "started");
  s.transitionOperation(op.operationId, "terminal");
}
test("the resumed lead reads code versions, reports and later work on the same request from durable context", (t) => {
  const w = world(t); let s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build and check the table");
  const one = reserve(s, h);
  const v1 = evidence(s, h, one, "code-version", "v1", { treeSha: "1".repeat(40), dirty: false }); finish(s, one);
  const two = reserve(s, h, "other-agent", [v1.id], "second");
  const note = evidence(s, h, two, "report", "note-1", { text: "Descending sort is ascending", label: "needs work", codeVersionId: v1.id, refersTo: [] }); finish(s, two);
  s.successor("lead", "resumed-lead"); s = w.reopen();
  const context = s.context({ sessionId: "resumed-lead" });
  assert.deepEqual(context.eligible.codeVersions.map((e) => e.id), [v1.id]);
  assert.deepEqual(context.eligible.reports.map((e) => [e.id, e.payload.label]), [[note.id, "needs work"]]);
  const source = context.requests[0].sourceSpans[0];
  // The same agent that already finished may be launched again on the same request: no new evidence or "round" is demanded.
  const again = s.reserveOperation({ sessionId: "resumed-lead", messageId: "assistant-2", callId: "again", agent: "agent", source, inputEvidenceIds: [v1.id, note.id] });
  assert.equal(again.status, "prepared");
  const v2 = evidence(s, h, again, "code-version", "v2", { treeSha: "2".repeat(40), dirty: false }); finish(s, again);
  const closing = reserve(s, h, "other-agent", [v2.id, note.id], "third");
  const reply = evidence(s, h, closing, "report", "note-2", { text: "Now it sorts", codeVersionId: v2.id, refersTo: [note.id] });
  s = w.reopen();
  const after = s.context({ sessionId: "resumed-lead" });
  assert.equal(after.requests[0].requestRevision, 1, "more work is not a new human ask revision");
  assert.deepEqual(after.eligible.reports.map((e) => e.id), [reply.id, note.id]);
  assert.deepEqual(after.eligible.reports[0].payload.refersTo, [note.id]);
  assert.equal(note.kind, "report");
});

test("a report can refer only to this request's code versions and reports; unknown kinds are refused", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const a = human(s, "human-a", "Build the table"), b = human(s, "human-b", "Export the CSV");
  const opA = reserve(s, a), opB = reserve(s, b, "dev", [], "call-b");
  const versionB = evidence(s, b, opB, "code-version", "version-b", { treeSha: "b".repeat(40) });
  const reportB = evidence(s, b, opB, "report", "report-b", { text: "About the CSV" });
  const ownVersion = evidence(s, a, opA, "code-version", "version-a", { treeSha: "a".repeat(40) });
  assert.throws(() => evidence(s, a, opA, "report", "foreign-version", { text: "x", codeVersionId: versionB.id }), { code: "invalid_input", message: "That code version isn't part of this request" });
  assert.throws(() => evidence(s, a, opA, "report", "foreign-report", { text: "x", refersTo: [reportB.id] }), { code: "invalid_input", message: "That report isn't part of this request" });
  assert.throws(() => evidence(s, a, opA, "report", "report-as-version", { text: "x", codeVersionId: reportB.id }), { code: "invalid_input" });
  assert.throws(() => evidence(s, a, opA, "report", "too-many", { text: "x", refersTo: Array.from({ length: 11 }, (_, i) => `ev_${i}`) }), { code: "invalid_input" });
  for (const kind of ["review", "finding", "revision", "terminal", "milestone", "build", "verification"]) assert.throws(() => evidence(s, a, opA, kind, `old-${kind}`), { code: "invalid_input", message: "Invalid evidence kind" }, kind);
  assert.equal(evidence(s, a, opA, "report", "ok", { text: "fine", label: "approved", codeVersionId: ownVersion.id }).payload.label, "approved");
});

test("evidence pages retain the watermark across reconnect and refuse changed, foreign or altered cursors", (t) => {
  const w = world(t); let s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table"), op = reserve(s, h);
  const first = evidence(s, h, op, "work-ended", "first");
  const second = evidence(s, h, op, "work-ended", "second");
  const page = s.evidence?.({ request: h.ref, limit: 1 });
  assert.ok(page, "durable evidence must be paged independently of the job store");
  assert.deepEqual(page.items.map((e) => e.item.id), [first.id]);
  assert.ok(page.nextCursor);
  s = w.reopen();
  const tail = s.evidence({ request: h.ref, limit: 1, cursor: page.nextCursor });
  assert.deepEqual(tail.items.map((e) => e.item.id), [second.id]);
  assert.equal(tail.projectionRevision, page.projectionRevision);
  assert.equal(tail.nextCursor, null);
  assert.throws(() => s.evidence({ request: h.ref, limit: 1, cursor: page.nextCursor + "x" }), { code: "stale_cursor" });
  const other = human(s, "other", "Another request");
  assert.throws(() => s.evidence({ request: other.ref, limit: 1, cursor: page.nextCursor }), { code: "stale_cursor" });
  assert.throws(() => s.evidence({ request: h.ref, limit: 1, cursor: page.nextCursor }), { code: "stale_cursor" });
  assert.equal(s.evidence({ request: h.ref }).items.length, 2);
});

test("pending first dispatch never binds to the old request and replays its unknown outcome even with tracking off", (t) => {
  const w = world(t); let s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const old = human(s, "old-human", "The previous request");
  const text = "Build a separate table", source = { userMessageId: "new-human", start: 0, end: text.length, quote: text };
  s.reserveHuman({ sessionId: "lead", messageId: source.userMessageId, text, createdAt: 1_000 });
  s.delivered({ sessionId: "lead", messageId: source.userMessageId, origin: "user" });
  const input = { sessionId: "lead", messageId: "assistant", callId: "first-call", agent: "dev", source };
  const pending = s.reserveOperation(input);
  assert.equal(pending.status, "pending_binding");
  assert.equal(pending.request, null);
  assert.equal(pending.attemptId, null);
  s.classify({ sessionId: "lead", messageId: source.userMessageId, intents: [{ kind: "new", title: text, span: { start: 0, end: text.length, quote: text } }] });
  s = w.reopen();
  const bound = s.resolvePending(pending.operationId);
  assert.equal(bound.operationId, pending.operationId);
  assert.notEqual(bound.request.requestId, old.ref.requestId);
  s.transitionOperation(bound.operationId, "launching");
  s.transitionOperation(bound.operationId, "unknown");
  s = w.reopen();
  const before = s.list().projectionRevision;
  const replay = s.reserveOperation(input);
  assert.equal(replay.status, "unknown");
  assert.equal(replay.childSessionId, bound.childSessionId);
  assert.equal(replay.launchMessageId, bound.launchMessageId);
  assert.equal(s.list().projectionRevision, before, "a replay is not a new durable observation");
  // A new call from the same source and agent is new work with its own attempt: tracking holds no per-agent slot.
  const second = s.reserveOperation({ ...input, callId: "new-call" });
  assert.equal(second.status, "prepared");
  assert.notEqual(second.attemptId, bound.attemptId);
  assert.throws(() => s.reserveOperation({ ...input, agent: "other" }), { code: "idempotency_conflict" });
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: false });
  assert.equal(s.reserveOperation(input).operationId, bound.operationId);
  assert.equal(s.context({ sessionId: "lead" }).enabled, false);
  assert.equal(s.detail(bound.request).request.request.requestId, bound.request.requestId);
});

test("tracking off cancels unclassified intake, refuses unlaunched effects and does not backfill on re-enable", (t) => {
  const w = world(t), s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table"), op = reserve(s, h);
  s.reserveHuman({ sessionId: "lead", messageId: "unsent", text: "Not delivered", createdAt: 1_000 });
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: false });
  assert.throws(() => s.transitionOperation(op.operationId, "launching"), { code: "not_enrolled" });
  w.now = 2_000;
  const e = s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  assert.equal(e.sinceAt, 2_000);
  assert.throws(() => s.delivered({ sessionId: "lead", messageId: "unsent", origin: "user" }), { code: "not_found" });
  assert.throws(() => s.reserveHuman({ sessionId: "lead", messageId: "gap", text: "During the gap", createdAt: 1_500 }), { code: "not_enrolled" });
  assert.equal(s.list().requests.length, 1);
});

test("corrupt or newer isolated stores are never initialized as empty or overwritten", (t) => {
  const corrupt = world(t);
  mkdirSync(join(corrupt.path, ".."), { recursive: true });
  const bytes = Buffer.from("not a SQLite store: retain these bytes");
  writeFileSync(corrupt.path, bytes);
  assert.throws(() => corrupt.store.list());
  assert.deepEqual(readFileSync(corrupt.path), bytes);

  const newer = world(t);
  mkdirSync(join(newer.path, ".."), { recursive: true });
  const d = new DatabaseSync(newer.path);
  d.exec("PRAGMA user_version=5; CREATE TABLE future_data(value TEXT); INSERT INTO future_data VALUES ('preserve me')");
  d.close();
  const before = readFileSync(newer.path);
  assert.throws(() => newer.store.list(), { code: "unsupported_version" });
  assert.deepEqual(readFileSync(newer.path), before);
});

test("duplicate intake/classification/evidence preserves IDs, source times and the durable watermark", (t) => {
  const w = world(t), s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Make the mockup"), op = reserve(s, h);
  const ev = evidence(s, h, op, "work-ended", "observed");
  const before = s.list().projectionRevision;
  s.reserveHuman({ sessionId: "lead", messageId: "human-1", text: h.source.quote, createdAt: 1_000 });
  s.delivered({ sessionId: "lead", messageId: "human-1", origin: "user" });
  const [classified] = s.classify({ sessionId: "lead", messageId: "human-1", intents: [{ kind: "new", title: h.source.quote, span: { start: 0, end: h.source.end, quote: h.source.quote } }] });
  w.now = 5_000;
  assert.equal(evidence(s, h, op, "work-ended", "observed").id, ev.id);
  assert.equal(classified.requestId, h.ref.requestId);
  assert.equal(s.list().projectionRevision, before);
  assert.equal(s.detail(h.ref).request.source.createdAt, 1_000);
  assert.equal(statSync(w.path).mode & 0o777, 0o600);
  assert.equal(statSync(join(w.path, "..")).mode & 0o777, 0o700);
  assert.throws(() => s.classify({ sessionId: "lead", messageId: "human-1", intents: [{ kind: "new", requestId: "forged", title: h.source.quote, span: { start: 0, end: h.source.end, quote: h.source.quote } }] }), { code: "idempotency_conflict" });
});

test("missing source returns actionable REQUEST_REQUIRED instead of guessing the sole request", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  human(s, "human-1", "Build the table");
  assert.throws(() => s.reserveOperation({ sessionId: "lead", messageId: "assistant", callId: "missing-source", agent: "dev" }), (e) => e.code === "REQUEST_REQUIRED" && /request_context/.test(e.message) && /source/.test(e.message));
  assert.equal(s.context({ sessionId: "lead" }).operations.length, 0);
});

test("the entire scoped context stays within 64 KiB, including duplicate code-version/report categories", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table"), op = reserve(s, h);
  evidence(s, h, op, "code-version", "large", { treeSha: "a".repeat(40), report: "x".repeat(40_000) });
  const context = s.context({ sessionId: "lead" });
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 64 * 1024);
  assert.equal(context.partial, true);
});

test("enrollment uses registry slugs, never a project title as identity", (t) => {
  const { store: s } = world(t);
  assert.throws(() => s.enroll({ sessionId: "lead", projectSlug: "pilot", enabled: true }), { code: "invalid_input" });
  assert.equal(s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true }).projectSlug, PROJECT);
});

function boxStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "request-labels-"));
  const s = createRequestStore({ path: join(dir, "state.sqlite"), now: () => 10 });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  s.enroll({ sessionId: "lead", projectSlug: "box-0123456789", enabled: true });
  return s;
}

test("a request's project is its own, an explicit project wins over inference and never relabels another project's ask", (t) => {
  const s = boxStore(t);
  const ask = (id, text, project) => { s.reserveHuman({ sessionId: "lead", messageId: id, text, createdAt: 10 }); s.delivered({ sessionId: "lead", messageId: id, origin: "user" }); return s.classify({ sessionId: "lead", messageId: id, intents: [{ kind: "new", title: text, span: { start: 0, end: text.length, quote: text }, project }] })[0]; };
  const r = ask("h", "Fix ronda signup", "ronda-0a1b2c3d4e");
  const ref = { projectSlug: "box-0123456789", requestId: r.requestId };
  assert.deepEqual(s.requestProjects(ref), ["box-0123456789", "ronda-0a1b2c3d4e"]);
  const bad = ask("h2", "Something", "not a slug");
  assert.deepEqual(s.requestProjects({ projectSlug: "box-0123456789", requestId: bad.requestId }), ["box-0123456789"], "an invalid label is ignored");
  const other = s.attachTarget({ sessionId: "lead", project: "tenanture-1b2c3d4e5f" });
  assert.equal(other.requestId, bad.requestId, "no request about that project: the most recent ask, never a refusal");
  assert.equal(s.context({ sessionId: "lead" }).requests.find((x) => x.request.requestId === bad.requestId).project, "tenanture-1b2c3d4e5f", "an unlabelled ask takes the explicit project");
  const explicit = s.attachTarget({ sessionId: "lead", requestId: r.requestId, project: "mantaui-2c3d4e5f60" });
  assert.equal(explicit.requestId, r.requestId);
  assert.deepEqual(s.requestProjects(ref), ["box-0123456789", "mantaui-2c3d4e5f60"], "the explicit project replaces the inferred one");
  // a later inference never overrides an explicit project
  const text = "Also sort descending";
  s.reserveHuman({ sessionId: "lead", messageId: "h3", text, createdAt: 10 }); s.delivered({ sessionId: "lead", messageId: "h3", origin: "user" });
  s.classify({ sessionId: "lead", messageId: "h3", intents: [{ kind: "revise", requestId: r.requestId, title: "Sort", span: { start: 0, end: text.length, quote: text }, project: "ronda-0a1b2c3d4e" }] });
  assert.deepEqual(s.requestProjects(ref), ["box-0123456789", "mantaui-2c3d4e5f60"]);
});

test("one message with two asks can store each under its own project", (t) => {
  const s = boxStore(t);
  const text = "Fix signup\nAdd export";
  s.reserveHuman({ sessionId: "lead", messageId: "two", text, createdAt: 10 }); s.delivered({ sessionId: "lead", messageId: "two", origin: "user" });
  const projects = s.classify({ sessionId: "lead", messageId: "two", intents: [{ kind: "new", title: "Signup", span: { start: 0, end: 10, quote: "Fix signup" }, project: "ronda-0a1b2c3d4e" }, { kind: "new", title: "Export", span: { start: 11, end: 21, quote: "Add export" }, project: "tenanture-1b2c3d4e5f" }] })
    .map((r) => s.requestProjects({ projectSlug: "box-0123456789", requestId: r.requestId }));
  assert.deepEqual(projects, [["box-0123456789", "ronda-0a1b2c3d4e"], ["box-0123456789", "tenanture-1b2c3d4e5f"]]);
});

test("a store written before schema 2 keeps its rows, drops the retired stage label, reaches schema 3 and takes new work", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-requests-v1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.sqlite");
  const old = new DatabaseSync(path);
  old.exec(`BEGIN IMMEDIATE; CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, cursor_key TEXT NOT NULL); CREATE TABLE enrollment (id TEXT PRIMARY KEY, root_session TEXT NOT NULL UNIQUE, project_slug TEXT NOT NULL, enabled INTEGER NOT NULL, since_at INTEGER NOT NULL); CREATE TABLE session_scope (session_id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES enrollment(id)); CREATE TABLE source (message_id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES enrollment(id), session_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL, input_hash TEXT NOT NULL, classification TEXT, classification_hash TEXT); CREATE INDEX source_enrollment ON source(enrollment_id, created_at, message_id); CREATE TABLE request (id TEXT PRIMARY KEY, enrollment_id TEXT NOT NULL REFERENCES enrollment(id), project_slug TEXT NOT NULL, revision INTEGER NOT NULL, record_revision INTEGER NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, source_span TEXT NOT NULL, source_session TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL); CREATE INDEX request_enrollment ON request(enrollment_id, updated_at DESC, id); CREATE TABLE request_revision (request_id TEXT NOT NULL REFERENCES request(id), revision INTEGER NOT NULL, source_span TEXT NOT NULL, source_session TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL, PRIMARY KEY(request_id,revision)); CREATE TABLE operation (id TEXT PRIMARY KEY, producer_key TEXT NOT NULL UNIQUE, input_hash TEXT NOT NULL, enrollment_id TEXT NOT NULL REFERENCES enrollment(id), request_id TEXT REFERENCES request(id), request_revision INTEGER, source_span TEXT NOT NULL, intent TEXT NOT NULL, agent TEXT NOT NULL, stage TEXT NOT NULL, status TEXT NOT NULL, attempt_id TEXT, child_session_id TEXT, job_id TEXT, launch_message_id TEXT, result_message_id TEXT); CREATE INDEX operation_scope ON operation(enrollment_id,request_id,request_revision,stage,agent,status); CREATE TABLE attempt (id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE REFERENCES operation(id), request_id TEXT NOT NULL REFERENCES request(id), request_revision INTEGER NOT NULL, session_id TEXT NOT NULL UNIQUE, stage TEXT NOT NULL, agent TEXT NOT NULL, inputs TEXT NOT NULL, status TEXT NOT NULL); CREATE TABLE evidence (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL REFERENCES request(id), request_revision INTEGER NOT NULL, attempt_id TEXT REFERENCES attempt(id), source_key TEXT NOT NULL UNIQUE, input_hash TEXT NOT NULL, kind TEXT NOT NULL, recorded_at INTEGER NOT NULL, data TEXT NOT NULL); CREATE INDEX evidence_request ON evidence(request_id,seq); CREATE TABLE evidence_ref (evidence_id TEXT NOT NULL REFERENCES evidence(id), referenced_id TEXT NOT NULL REFERENCES evidence(id), PRIMARY KEY(evidence_id,referenced_id)); CREATE TABLE finding_resolution (finding_id TEXT PRIMARY KEY REFERENCES evidence(id), review_id TEXT NOT NULL REFERENCES evidence(id)); PRAGMA user_version=1;`);
  old.prepare("INSERT INTO meta VALUES (1,0,'k')").run();
  old.prepare("INSERT INTO enrollment VALUES ('enr_1','old-lead',?,1,0)").run(PROJECT);
  old.prepare("INSERT INTO session_scope VALUES ('old-lead','enr_1')").run();
  const span = JSON.stringify({ userMessageId: "m1", start: 0, end: 4, quote: "Make" });
  old.prepare("INSERT INTO request VALUES ('req_1','enr_1',?,1,1,'Old ask','Old ask',?,'old-lead',0,0)").run(PROJECT, span);
  old.prepare("INSERT INTO request_revision VALUES ('req_1',1,?,'old-lead','Old ask','Old ask')").run(span);
  old.prepare("INSERT INTO operation VALUES ('op_old','pk','h','enr_1','req_1',1,?,'{\"stage\":\"review\"}','reviewer','review','terminal','att_old','ses_old','job_old','msg_a','msg_b')").run(span);
  old.prepare("INSERT INTO attempt VALUES ('att_old','op_old','req_1',1,'ses_old','review','reviewer','[]','terminal')").run();
  old.exec("COMMIT");
  old.close();

  const s = createRequestStore({ path, now: () => 1_000 });
  t.after(() => s.close());
  assert.equal(s.detail({ projectSlug: PROJECT, requestId: "req_1" }).request.title, "Old ask");
  const context = s.context({ sessionId: "ses_old" });
  assert.equal(context.attempt.agent, "reviewer");
  assert.equal("stage" in context.attempt, false);
  assert.equal(context.operations.length, 1);
  assert.equal("stage" in context.operations[0], false);

  const check = new DatabaseSync(path, { readOnly: true });
  const columns = (table) => check.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  assert.equal(columns("operation").includes("stage"), false);
  assert.equal(columns("attempt").includes("stage"), false);
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 4);
  assert.equal(check.prepare("SELECT agent FROM operation WHERE id='op_old'").get().agent, "reviewer", "the rest of the old row is untouched");
  check.close();

  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const op = reserve(s, human(s, "human-1", "Build the table"));
  assert.equal(op.status, "prepared", "new work is accepted on a migrated store");
});


test("a request's work row is plain facts: who is running, how much finished, the newest code version and the newest report", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table");
  const empty = s.readList({ sessionId: "lead" }).requests[0];
  assert.deepEqual(empty.work, { running: [], finishedCount: 0, latestCodeVersion: null, latestReport: null, unknownStart: false });
  assert.equal(empty.delivery, null);
  assert.equal("notify" in empty, false, "completion notification is not tracking's");
  const first = reserve(s, h, "agent-one");
  evidence(s, h, first, "code-version", "v1", { commitSha: "a".repeat(40), treeSha: "1".repeat(40) }); finish(s, first);
  const running = reserve(s, h, "agent-two", [], "second");
  s.transitionOperation(running.operationId, "launching"); s.transitionOperation(running.operationId, "started");
  s.recordEvidence({ request: h.ref, requestRevision: 1, attemptId: running.attemptId, sourceKey: "report-1", kind: "report", summary: "Looks wrong on mobile", observedAt: 1_000,
    payload: { text: "Looks wrong on mobile\nthe second line", label: "changes required", agent: "agent-two", codeVersionId: null, refersTo: [] } });
  const work = s.readList({ sessionId: "lead" }).requests[0].work;
  assert.deepEqual(work.running, [{ attemptId: running.attemptId, agent: "agent-two", startedAt: 1_000 }]);
  assert.equal(work.finishedCount, 1);
  assert.equal(work.latestCodeVersion.commitSha, "a".repeat(40));
  assert.equal(work.latestCodeVersion.attemptId, first.attemptId);
  assert.deepEqual({ ...work.latestReport, id: undefined, recordedAt: undefined }, { id: undefined, label: "changes required", firstLine: "Looks wrong on mobile", agent: "agent-two", recordedAt: undefined });
  assert.equal(work.unknownStart, false);
  const stuck = reserve(s, h, "agent-three", [], "third");
  s.transitionOperation(stuck.operationId, "launching"); s.transitionOperation(stuck.operationId, "unknown");
  assert.equal(s.readDetail(h.ref).request.work.unknownStart, true);
});

test("who may report: a started attempt about its own request, or a tracked conversation's lead about its own requests", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  s.enroll({ sessionId: "other-lead", projectSlug: PROJECT, enabled: true });
  const mine = human(s, "mine", "Build the table"), theirs = human(s, "theirs", "Export a CSV", "other-lead");
  const op = reserve(s, mine, "any-name");
  assert.throws(() => s.scopeForReport({ sessionId: op.childSessionId }), { code: "NOT_BOUND" }, "an attempt that has not started can't report");
  s.transitionOperation(op.operationId, "launching");
  assert.deepEqual(s.scopeForReport({ sessionId: op.childSessionId, requestId: theirs.ref.requestId }), { request: mine.ref, requestRevision: 1, attemptId: op.attemptId, agent: "any-name", inputs: [] }, "an attempt reports about its own request whatever it names");
  assert.deepEqual(s.scopeForReport({ sessionId: "lead", requestId: mine.ref.requestId }), { request: mine.ref, requestRevision: 1, attemptId: null, agent: null, inputs: [] });
  assert.throws(() => s.scopeForReport({ sessionId: "lead", requestId: theirs.ref.requestId }), { code: "not_found" });
  assert.throws(() => s.scopeForReport({ sessionId: "lead" }), { code: "invalid_input" });
  assert.throws(() => s.scopeForReport({ sessionId: "nobody", requestId: mine.ref.requestId }), { code: "not_found" });
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: false });
  assert.throws(() => s.scopeForReport({ sessionId: "lead", requestId: mine.ref.requestId }), { code: "not_enrolled" });
});

// A schema 2 store holding every kind of evidence the review-and-delivery design wrote, built by turning a fresh store back into schema 2's shape.
function schema2World(t, { copyStore } = {}) {
  const w = world(t), s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table");
  const dev = reserve(s, h, "dev"), checker = reserve(s, h, "someone", [], "check");
  s.close();
  const raw = new DatabaseSync(w.path);
  // (the world above is already a schema 4 store: take the tracker's tables away so the older file really is older)
  raw.exec("DROP TABLE dispatch; DROP TABLE duty; DROP TABLE tracker_session; DROP TABLE item_event; DROP TABLE item_link; DROP TABLE item_label; DROP TABLE label_rule; DROP TABLE label; DROP TABLE item");
  raw.exec("ALTER TABLE attempt DROP COLUMN started_at; CREATE TABLE finding_resolution (finding_id TEXT PRIMARY KEY REFERENCES evidence(id), review_id TEXT NOT NULL REFERENCES evidence(id))");
  const add = (id, attempt, key, kind, summary, payload) => { raw.prepare("INSERT INTO request_journal(request_id,type,item_id) VALUES (?,'evidence',?)").run(h.ref.requestId, id); return raw.prepare("INSERT INTO evidence (id,request_id,request_revision,attempt_id,source_key,input_hash,kind,recorded_at,data) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id, h.ref.requestId, 1, attempt, key, "old-hash", kind, 1_500, JSON.stringify({ summary, payload, sourceCreatedAt: null, sourceCompletedAt: null, observedAt: 1_500, availability: "available" })); };
  add("ev_rev", dev.attemptId, "revision:job1", "revision", "Committed output captured before cleanup", { commitSha: "c".repeat(40), treeSha: "t".repeat(40), dirty: false });
  add("ev_find1", checker.attemptId, "review-finding:job2:0", "finding", "Sort is wrong", { revisionEvidenceId: "ev_rev", text: "Sort is wrong" });
  add("ev_find2", checker.attemptId, "review-finding:job2:1", "finding", "Header misaligned", { revisionEvidenceId: "ev_rev", text: "Header misaligned" });
  add("ev_rev2", dev.attemptId, "revision:job3", "revision", "Committed output captured before cleanup", { commitSha: "d".repeat(40), treeSha: "u".repeat(40), dirty: false });
  add("ev_review1", checker.attemptId, "review:job2", "review", "Independent review: changes-required", { revisionEvidenceId: "ev_rev", reviewedTreeShaBefore: "t".repeat(40), reviewedTreeShaAfter: "t".repeat(40), verdict: "changes-required", findingEvidenceIds: ["ev_find1", "ev_find2"], resolvedFindingEvidenceIds: [] });
  add("ev_review2", checker.attemptId, "review:job4", "review", "Independent review: approved", { revisionEvidenceId: "ev_rev2", reviewedTreeShaBefore: "u".repeat(40), reviewedTreeShaAfter: "v".repeat(40), verdict: "approved", findingEvidenceIds: [], resolvedFindingEvidenceIds: ["ev_find1"] });
  add("ev_build", dev.attemptId, "build:x", "build", "Fixture build", { buildId: "b1" });
  add("ev_deploy", dev.attemptId, "deploy:x", "deployment", "Deployed to the fixture", { environment: "test" });
  add("ev_plan", dev.attemptId, "plan:x", "check-plan", "Pinned checks", { hash: "h" });
  add("ev_verify", dev.attemptId, "verify:x", "verification", "Fixture verified", { runId: "r" });
  add("ev_nomination", checker.attemptId, "review-nomination:x", "milestone", "Review submitted; waiting for its final clean-tree check", { verdict: "approved" });
  add("ev_noversion", dev.attemptId, "revision-unavailable:job5", "milestone", "Output isn't a clean committed snapshot; no code version was recorded", { reason: "uncommitted-or-unavailable-output" });
  add("ev_end", dev.attemptId, "terminal:job1", "terminal", "Execution ended; this alone does not establish delivery", { jobId: "job1", status: "done" });
  raw.prepare("INSERT INTO request_answer(id,request_id,request_revision,source_key,data) VALUES ('ans_old',?,1,'old-answer',?)").run(h.ref.requestId, JSON.stringify({ finding: "Sorted", sources: [], observedAt: 1, recordedAt: 1_600, artifacts: [], coverage: "answer" }));
  raw.exec("INSERT INTO evidence_ref VALUES ('ev_find1','ev_rev'),('ev_review1','ev_rev'),('ev_review1','ev_find1'),('ev_review2','ev_rev2'),('ev_review2','ev_find1')");
  raw.exec("INSERT INTO finding_resolution VALUES ('ev_find1','ev_review2')");
  raw.exec("CREATE TABLE IF NOT EXISTS request_delivery (kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id))");
  raw.prepare("INSERT INTO request_delivery VALUES ('projection','p1','{\"phase\":\"reviewing\"}'),('notification','n1','{\"state\":\"pending\"}')").run();
  raw.exec("PRAGMA user_version=2");
  raw.close();
  return { w, h, make: (opts = {}) => createRequestStore({ path: w.path, now: () => 1_000, ...(copyStore ? { copyStore } : {}), ...opts }) };
}

test("schema 3 converts every old kind of evidence to a plain fact, keeps the rest, and makes one safety copy first", (t) => {
  const { w, h, make } = schema2World(t);
  const s = make(); t.after(() => s.close());
  const items = s.readEvidence({ request: h.ref, limit: 50 }).items.map((i) => i.item).filter((i) => i.kind);
  const by = Object.fromEntries(items.map((i) => [i.id, i]));
  assert.deepEqual(items.map((i) => i.kind).sort(), ["code-version", "code-version", "ended-uncommitted", "legacy", "legacy", "legacy", "legacy", "legacy", "report", "report", "report", "report", "work-ended"]);
  assert.equal(by.ev_rev.kind, "code-version");
  assert.equal(by.ev_rev.payload.commitSha, "c".repeat(40));
  assert.equal(by.ev_find1.kind, "report");
  assert.deepEqual([by.ev_find1.payload.label, by.ev_find1.payload.text, by.ev_find1.payload.codeVersionId, by.ev_find1.payload.refersTo], ["finding", "Sort is wrong", "ev_rev", []]);
  assert.deepEqual([by.ev_review1.payload.label, by.ev_review1.payload.codeVersionId, by.ev_review1.payload.refersTo, by.ev_review1.payload.checkoutUnchanged], ["changes-required", "ev_rev", [], true], "the verdict word survives only as the label");
  assert.deepEqual([by.ev_review2.payload.label, by.ev_review2.payload.refersTo, by.ev_review2.payload.checkoutUnchanged], ["approved", ["ev_find1"], false], "a resolution link becomes a reference");
  assert.equal(by.ev_review1.payload.agent, "someone");
  for (const id of ["ev_build", "ev_deploy", "ev_plan", "ev_verify", "ev_nomination"]) assert.equal(by[id].kind, "legacy", id);
  assert.equal(by.ev_deploy.payload.legacyKind, "deployment");
  assert.deepEqual(by.ev_deploy.payload.original.payload, { environment: "test" }, "the original record is kept read-only");
  // The timeline also carries the request's revision and its answer, in time order: ask first, answer last, the work between.
  const all = s.readEvidence({ request: h.ref, limit: 50 }).items;
  assert.deepEqual([all[0].type, all.at(-1).type], ["revision", "answer"]);
  assert.equal(all.filter((i) => i.type === "revision").length, 1);
  assert.equal(all.at(-1).item.finding, "Sorted");
  assert.equal(by.ev_noversion.kind, "ended-uncommitted");
  assert.equal(by.ev_end.kind, "work-ended");
  // The store was opened for real: new work still works, the old row can be re-recorded idempotently (its hash was recomputed).
  const again = s.recordEvidence({ request: h.ref, requestRevision: 1, attemptId: by.ev_rev.attemptId, sourceKey: "code-version:job1", kind: "code-version", summary: "Committed output captured before cleanup", observedAt: 1_500, payload: { commitSha: "c".repeat(40), treeSha: "t".repeat(40), dirty: false } });
  assert.equal(again.id, "ev_rev");
  const check = new DatabaseSync(w.path, { readOnly: true });
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 4);
  assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name='finding_resolution'").get(), undefined);
  assert.equal(check.prepare("SELECT COUNT(*) AS n FROM request_delivery WHERE kind='projection'").get().n, 0, "derived phases are dropped");
  assert.equal(check.prepare("SELECT COUNT(*) AS n FROM request_delivery WHERE kind='notification'").get().n, 1, "the notification history stays");
  assert.equal(check.prepare("SELECT COUNT(*) AS n FROM evidence").get().n, 13, "no row lost");
  check.close();
  const copies = readdirSync(join(w.path, "..")).filter((n) => n.startsWith("state.sqlite.pre-v3-"));
  assert.deepEqual(copies, ["state.sqlite.pre-v3-1970-01-01"]);
  const copy = new DatabaseSync(join(w.path, "..", copies[0]), { readOnly: true });
  assert.equal(copy.prepare("PRAGMA user_version").get().user_version, 2, "the copy is the store as it was");
  assert.equal(copy.prepare("SELECT kind FROM evidence WHERE id='ev_review1'").get().kind, "review");
  copy.close();
  s.close();
  const reopened = make(); t.after(() => reopened.close());
  assert.equal(reopened.readEvidence({ request: h.ref, limit: 50 }).items.length >= 13, true);
  assert.equal(readdirSync(join(w.path, "..")).filter((n) => n.startsWith("state.sqlite.pre-v3-")).length, 1, "a later start makes no second copy");
});

/** A store whose safety copy can't be made until `copy.fail` is cleared: opened once, it refuses; `raw` is the file it left, read-only. */
function storeWithoutSafetyCopy(t, worldOf) {
  const copy = { fail: true };
  const world = worldOf(t, { copyStore: (d, path, opts) => { if (copy.fail) throw new RequestError("tracking_unavailable", "Request tracking couldn't make a safety copy of its store, so it was left unchanged (disk full)", 503); return copyStoreBeforeV3(d, path, opts); } });
  const s = world.make();
  assert.throws(() => s.readList({}), { code: "tracking_unavailable", message: /safety copy/ });
  s.close();
  return { ...world, copy, raw: new DatabaseSync(world.w.path, { readOnly: true }) };
}

test("when the safety copy can't be made nothing is rewritten, tracking says so, and the store opens once a copy can be made", (t) => {
  const { w, h, make, copy, raw } = storeWithoutSafetyCopy(t, schema2World);
  assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 2);
  assert.equal(raw.prepare("SELECT kind FROM evidence WHERE id='ev_review1'").get().kind, "review", "nothing was rewritten");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM request_delivery WHERE kind='projection'").get().n, 1);
  assert.ok(raw.prepare("SELECT name FROM sqlite_master WHERE name='finding_resolution'").get());
  raw.close();
  assert.equal(readdirSync(join(w.path, "..")).filter((n) => n.startsWith("state.sqlite.pre-v3-")).length, 0);
  copy.fail = false;
  const later = make(); t.after(() => later.close());
  assert.equal(later.readEvidence({ request: h.ref, limit: 50 }).items.some((i) => i.item.id === "ev_review1" && i.item.kind === "report"), true);
});

test("the real safety copy is refused when the disk has too little room, and leaves no partial file", (t) => {
  const { w, make } = schema2World(t, { copyStore: (d, path, opts) => copyStoreBeforeV3(d, path, { ...opts, freeBytes: () => 10 }) });
  const s = make();
  assert.throws(() => s.readList({}), { code: "tracking_unavailable", message: /only 10 bytes free/ });
  s.close();
  assert.deepEqual(readdirSync(join(w.path, "..")).filter((n) => n.includes("pre-v3")), []);
});

test("the timeline pages a request's revisions, answers and work together, in the order they were recorded", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Make the table sortable");
  const op = reserve(s, h, "any-agent");
  evidence(s, h, op, "code-version", "v1", { commitSha: "a".repeat(40), treeSha: "1".repeat(40) });
  s.saveAnswers({ key: "answer-1", sessionId: "lead", source: { messageId: "reply-1", createdAt: 1_000, completedAt: 1_001, observedAt: 1_002 },
    answers: [{ request: h.ref, requestRevision: 1, receiptIds: [], coverage: "answer", findings: [{ partId: "p1", start: 0, end: 5, quote: "Sorted" }] }] });
  const text = "Make it descending too";
  s.reserveHuman({ sessionId: "lead", messageId: "human-2", text, createdAt: 2_000 }); s.delivered({ sessionId: "lead", messageId: "human-2", origin: "user" });
  s.classify({ sessionId: "lead", messageId: "human-2", intents: [{ kind: "revise", requestId: h.ref.requestId, title: "Sort both ways", span: { start: 0, end: text.length, quote: text } }] });
  s.recordEvidence({ request: h.ref, requestRevision: 2, sourceKey: "report-2", kind: "report", summary: "Both ways", payload: { text: "Both ways", label: "ok", refersTo: [] }, observedAt: 3_000 });
  const page = (cursor) => s.readEvidence({ request: h.ref, limit: 2, cursor });
  const seen = []; let next = null;
  do { const p = page(next); seen.push(...p.items); next = p.nextCursor; } while (next);
  assert.deepEqual(seen.map((i) => i.type), ["revision", "attempt", "evidence", "answer", "revision", "evidence"], "paged two at a time, nothing lost or repeated");
  assert.deepEqual(seen.map((i) => i.sequence), [...seen.map((i) => i.sequence)].sort((a, b) => a - b));
  assert.deepEqual([seen[0].item.requestRevision, seen[0].item.title, seen[0].item.quote, seen[0].item.createdAt], [1, "Make the table sortable", "Make the table sortable", 1_000]);
  assert.deepEqual([seen[3].item.finding, seen[3].item.requestRevision], ["Sorted", 1]);
  assert.deepEqual([seen[4].item.requestRevision, seen[4].item.title, seen[4].item.createdAt], [2, "Sort both ways", 2_000]);
  assert.equal(seen[1].item.agent, "any-agent");
  // Answer history is unchanged and still its own read.
  assert.equal(s.readHistory({ request: h.ref }).items.length, 1);
});

// A schema 3 store as an earlier box left it: `operation` with its NOT NULL enrollment and source, none of the tracker's tables.
function schema3World(t, { copyStore } = {}) {
  const w = world(t), s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table");
  const op = reserve(s, h, "dev");
  s.close();
  const raw = new DatabaseSync(w.path);
  raw.exec(`DROP TABLE dispatch; DROP TABLE duty; DROP TABLE tracker_session; DROP TABLE item_event; DROP TABLE item_link; DROP TABLE item_label; DROP TABLE label_rule; DROP TABLE label; DROP TABLE item;
    PRAGMA foreign_keys=OFF;
    CREATE TABLE operation_old (id TEXT PRIMARY KEY, producer_key TEXT NOT NULL UNIQUE, input_hash TEXT NOT NULL, enrollment_id TEXT NOT NULL REFERENCES enrollment(id), request_id TEXT REFERENCES request(id), request_revision INTEGER, source_span TEXT NOT NULL, intent TEXT NOT NULL, agent TEXT NOT NULL, status TEXT NOT NULL, attempt_id TEXT, child_session_id TEXT, job_id TEXT, launch_message_id TEXT, result_message_id TEXT);
    INSERT INTO operation_old SELECT id,producer_key,input_hash,enrollment_id,request_id,request_revision,source_span,intent,agent,status,attempt_id,child_session_id,job_id,launch_message_id,result_message_id FROM operation;
    DROP INDEX operation_scope; DROP TABLE operation; ALTER TABLE operation_old RENAME TO operation;
    CREATE INDEX operation_scope ON operation(enrollment_id,request_id,request_revision,agent,status);
    PRAGMA user_version=3; PRAGMA foreign_keys=ON;`);
  raw.close();
  return { w, h, op, make: (opts = {}) => createRequestStore({ path: w.path, now: () => 1_000, ...(copyStore ? { copyStore } : {}), ...opts }) };
}

test("schema 4 adds the tracker's tables, keeps every operation and attempt, lets a system launch have no human source, and copies the store first", (t) => {
  const { w, h, op, make } = schema3World(t);
  const s = make(); t.after(() => s.close());
  assert.equal(s.context({ sessionId: op.childSessionId }).attempt.agent, "dev", "work recorded before the step is still there");
  s.close();
  const check = new DatabaseSync(w.path);
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 4);
  const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const name of ["item", "label", "label_rule", "item_label", "item_link", "item_event", "dispatch", "duty", "tracker_session"]) assert.ok(tables.includes(name), name);
  assert.equal(check.prepare("SELECT producer_kind FROM operation WHERE id=?").get(op.operationId).producer_kind, "request");
  assert.equal(check.prepare("SELECT COUNT(*) AS n FROM attempt").get().n, 1);
  check.prepare("INSERT INTO operation (id,producer_key,input_hash,producer_kind,intent,agent,status) VALUES ('op_sys','k','h','system','{}','dev','prepared')").run();
  assert.equal(check.prepare("SELECT enrollment_id,source_span FROM operation WHERE id='op_sys'").get().enrollment_id, null);
  assert.deepEqual(check.prepare("PRAGMA foreign_key_check").all(), []);
  check.close();
  const copies = readdirSync(join(w.path, "..")).filter((n) => n.startsWith("state.sqlite.pre-v4-"));
  assert.deepEqual(copies, ["state.sqlite.pre-v4-1970-01-01"]);
  const copy = new DatabaseSync(join(w.path, "..", copies[0]), { readOnly: true });
  assert.equal(copy.prepare("PRAGMA user_version").get().user_version, 3, "the copy is the store as it was");
  copy.close();
  const again = make(); t.after(() => again.close());
  again.available();
  assert.equal(readdirSync(join(w.path, "..")).filter((n) => n.startsWith("state.sqlite.pre-v4-")).length, 1, "a later start makes no second copy");
  assert.ok(h);
});

test("when the schema 4 safety copy can't be made nothing changes and the store opens once a copy can be made", (t) => {
  const { make, copy, raw } = storeWithoutSafetyCopy(t, schema3World);
  assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 3);
  assert.equal(raw.prepare("SELECT name FROM sqlite_master WHERE name='item'").get(), undefined, "no tracker table was made");
  raw.close();
  copy.fail = false;
  const later = make(); t.after(() => later.close());
  later.available();
});

/** A schema 3 store whose step to 4 fails every time (an operation pointing at an enrollment that isn't there): returns how to open it. */
function failingStep4World(t, days) {
  const world = schema3World(t);
  const raw = new DatabaseSync(world.w.path);
  raw.exec("PRAGMA foreign_keys=OFF; UPDATE operation SET enrollment_id='gone'");
  raw.close();
  const day = { n: 0 };
  const openFails = () => {
    const s = createRequestStore({ path: world.w.path, now: () => Date.parse("2026-12-07T10:00:00Z") + days[day.n] * 86_400_000 });
    assert.throws(() => s.readList({}), { code: "tracking_unavailable" });
    s.close();
  };
  const copies = () => readdirSync(join(world.w.path, "..")).filter((n) => n.includes(".pre-v4-")).sort();
  return { ...world, openFails, copies, nextDay: () => { day.n++; } };
}

test("a schema 4 step that keeps failing reuses its one safety copy on every later open, on the same day and on later days", (t) => {
  const { w, openFails, copies, nextDay } = failingStep4World(t, [0, 0, 1, 2]);
  openFails();
  assert.deepEqual(copies(), ["state.sqlite.pre-v4-2026-12-07"]);
  openFails();
  nextDay(); nextDay(); openFails();
  nextDay(); openFails();
  assert.deepEqual(copies(), ["state.sqlite.pre-v4-2026-12-07"], "no second full copy");
  const check = new DatabaseSync(w.path, { readOnly: true });
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 3, "the failed step left the store at 3");
  check.close();
});

test("a failing step reuses its safety copy even when the disk now has too little room for another", (t) => {
  const { w, openFails, copies } = failingStep4World(t, [0, 0]);
  openFails();
  const s = createRequestStore({ path: w.path, now: () => 1_000, copyStore: (d, path, opts) => copyStoreBeforeV3(d, path, { ...opts, freeBytes: () => 10 }) });
  assert.throws(() => s.readList({}), (e) => e.code === "tracking_unavailable" && !/safety copy/.test(e.message), "it fails on the migration, not on the disk check");
  s.close();
  assert.equal(copies().length, 1);
});

test("a safety copy of an older state of the store is not reused: the store changed since, so it gets a fresh copy", (t) => {
  const { w, openFails, copies, nextDay } = failingStep4World(t, [0, 1]);
  openFails();
  const raw = new DatabaseSync(w.path);
  raw.exec("UPDATE meta SET revision=revision+1");
  raw.close();
  nextDay(); openFails();
  assert.deepEqual(copies(), ["state.sqlite.pre-v4-2026-12-07", "state.sqlite.pre-v4-2026-12-08"]);
});

test("a copy of a different step is not reused for this one", (t) => {
  const { w, openFails, copies } = failingStep4World(t, [0]);
  // a copy made for the step to 3 (an earlier step, a different store state) sits beside the store
  const live = new DatabaseSync(w.path);
  copyStoreBeforeV3(live, w.path, { now: () => 1_000, tag: "pre-v3" });
  live.close();
  openFails();
  assert.deepEqual(copies(), ["state.sqlite.pre-v4-2026-12-07"], "the pre-v4 copy was still made");
});

test("a store created now has the tracker's tables and no safety copy to make", (t) => {
  const w = world(t);
  w.store.available();
  w.store.close();
  const check = new DatabaseSync(w.path, { readOnly: true });
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 4);
  assert.ok(check.prepare("SELECT name FROM sqlite_master WHERE name='dispatch'").get());
  check.close();
  assert.deepEqual(readdirSync(join(w.path, "..")).filter((n) => n.includes(".pre-v")), []);
});

test("the light read for attribution equals the request list's own fields, order and 20-request limit", (t) => {
  const w = world(t), s = w.store;
  assert.deepEqual(s.attributionList("lead"), { rows: [], partial: false }, "a conversation that isn't tracked has none");
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const span = (text) => ({ start: 0, end: text.length, quote: text });
  const say = (id, text, intent) => {
    w.now++; // newest change first: each request gets its own time
    s.reserveHuman({ sessionId: "lead", messageId: id, text, createdAt: 1_000 });
    s.delivered({ sessionId: "lead", messageId: id, origin: "user" });
    return s.classify({ sessionId: "lead", messageId: id, intents: [{ span: span(text), ...intent }] })[0];
  };
  // The old mapping, from the public reads it was made of.
  const old = () => {
    const view = s.readList({ sessionId: "lead", limit: 20 });
    return { rows: view.requests.map((r) => ({ request: r.request, requestRevision: r.requestRevision, objective: r.objective, sourceSpans: s.sourceSpans(r.request, r.requestRevision), sourceCreatedAt: r.source.createdAt })), partial: Boolean(view.nextCursor) };
  };
  const first = human(s, "m-0", "Request 0");
  for (let i = 1; i < 20; i++) w.now++, human(s, `m-${i}`, `Request ${i}`);
  say("revise", "Now with totals", { kind: "revise", title: "Totals", requestId: first.ref.requestId });
  const [unsure] = [say("unsure", "Make it blue", { kind: "uncertain" })];
  say("clarify", "The first one", { kind: "revise", title: "Blue", requestId: first.ref.requestId, resolvesIntakeId: unsure.intakeId });
  assert.equal(s.attributionList("lead").partial, false);
  assert.deepEqual(s.attributionList("lead"), old());
  for (let i = 20; i < 23; i++) w.now++, human(s, `m-${i}`, `Request ${i}`);
  const light = s.attributionList("lead");
  assert.equal(light.rows.length, 20);
  assert.equal(light.partial, true);
  assert.deepEqual(light, old());
});

// A handoff's work goes to the ask the launching turn answers, not to the box's guess from a project label (tracker #40).
function turnWorld(t) {
  const s = boxStore(t);
  const P = "mantaui-2c3d4e5f60", Q = "tenanture-1b2c3d4e5f";
  let clock = 100;
  const say = (id, text, intents) => {
    s.reserveHuman({ sessionId: "lead", messageId: id, text, createdAt: clock++ }); s.delivered({ sessionId: "lead", messageId: id, origin: "user" });
    if (!intents) return [];
    return s.classify({ sessionId: "lead", messageId: id, intents: intents.map((i) => ({ title: text, span: { start: 0, end: text.length, quote: text }, ...i })) });
  };
  const old = say("old", "Cheap design, go ahead", [{ kind: "new", project: P }])[0];
  const labelOf = (r) => s.requestProjects({ projectSlug: "box-0123456789", requestId: r.requestId })[1] ?? null;
  return { s, P, Q, say, old, labelOf };
}

test("a launch naming a project goes to the one ask of the turn's message, not the newest ask about that project, and relabels an inferred label", (t) => {
  const { s, P, say, old, labelOf } = turnWorld(t);
  const [fresh] = say("fresh", "Make a routine session a regular chat", [{ kind: "new", project: "ethernal-0a1b2c3d4e" }]);
  assert.equal(labelOf(fresh), "ethernal-0a1b2c3d4e");
  const target = s.attachTarget({ sessionId: "lead", project: P, turnMessageId: "fresh" });
  assert.equal(target.requestId, fresh.requestId);
  assert.notEqual(target.requestId, old.requestId);
  assert.equal(target.why, "the ask the launching turn answers");
  assert.equal(labelOf(fresh), P, "the inferred label gives way to the named project");
});

test("the turn's ask never overrules a cited message or a named request", (t) => {
  const { s, P, say, old } = turnWorld(t);
  say("fresh", "Something new", [{ kind: "new" }]);
  const cited = s.attachTarget({ sessionId: "lead", project: P, turnMessageId: "fresh", source: { userMessageId: "old", start: 0, end: 21, quote: "Cheap design, go ahead" } });
  assert.equal(cited.requestId, old.requestId);
  assert.equal(cited.why, "the caller's source");
  const named = s.attachTarget({ sessionId: "lead", project: P, turnMessageId: "fresh", requestId: old.requestId });
  assert.equal(named.requestId, old.requestId);
  assert.equal(named.why, "the caller's request");
});

test("a launch from a turn with no known human message keeps the project guess", (t) => {
  const { s, P, say, old } = turnWorld(t);
  say("fresh", "Something new", [{ kind: "new" }]);
  for (const turnMessageId of [null, "a-job-ended-notice", "never-stored"]) {
    const target = s.attachTarget({ sessionId: "lead", project: P, turnMessageId });
    assert.equal(target.requestId, old.requestId, String(turnMessageId));
    assert.equal(target.why, "the most recent request about that project");
  }
});

test("a turn message that is unclassified, holds two asks, or holds an ask plus an unresolved uncertain span keeps today's choice", (t) => {
  const { s, P, say, old } = turnWorld(t);
  const text = "Fix signup\nAdd export";
  const span = (start, end) => ({ start, end, quote: text.slice(start, end) });
  say("raw", "Unclassified message");
  say("two", text, [{ kind: "new", span: span(0, 10) }, { kind: "new", span: span(11, 21) }]);
  say("mixed", text, [{ kind: "new", span: span(0, 10) }, { kind: "uncertain", span: span(11, 21) }]);
  for (const turnMessageId of ["raw", "two", "mixed"]) {
    const target = s.attachTarget({ sessionId: "lead", project: P, turnMessageId });
    assert.equal(target.requestId, old.requestId, turnMessageId);
    assert.equal(target.why, "the most recent request about that project", turnMessageId);
  }
});

test("a follow-up next to one ask still counts as one ask", (t) => {
  const { s, P, say } = turnWorld(t);
  const text = "Fix signup\nthanks";
  const [ask] = say("one", text, [{ kind: "new", span: { start: 0, end: 10, quote: "Fix signup" } }, { kind: "follow_up", span: { start: 11, end: 17, quote: "thanks" } }]);
  assert.equal(s.attachTarget({ sessionId: "lead", project: P, turnMessageId: "one" }).requestId, ask.requestId);
});

test("an explicit project label on the turn's ask is not flipped by a later launch naming another project", (t) => {
  const { s, P, Q, say, labelOf } = turnWorld(t);
  const [fresh] = say("fresh", "Something new", [{ kind: "new" }]);
  s.attachTarget({ sessionId: "lead", requestId: fresh.requestId, project: Q });
  assert.equal(labelOf(fresh), Q);
  const target = s.attachTarget({ sessionId: "lead", project: P, turnMessageId: "fresh" });
  assert.equal(target.requestId, fresh.requestId);
  assert.equal(target.why, "the ask the launching turn answers");
  assert.equal(labelOf(fresh), Q);
});

test("a launch naming no project keeps today's reason and request for a single-ask turn", (t) => {
  const { s, say, old } = turnWorld(t);
  const [fresh] = say("fresh", "Something new", [{ kind: "new" }]);
  const target = s.attachTarget({ sessionId: "lead", turnMessageId: "fresh" });
  assert.equal(target.requestId, fresh.requestId);
  assert.equal(target.why, "the most recent human ask");
  assert.notEqual(target.requestId, old.requestId);
});
