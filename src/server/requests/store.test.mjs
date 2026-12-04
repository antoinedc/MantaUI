import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";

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
function reserve(s, h, agent = "dev", stage = "develop", inputs = [], callId = "call-1") {
  return s.reserveOperation({ sessionId: "lead", messageId: "assistant-1", callId, agent, stage, source: h.source, inputEvidenceIds: inputs, intent: { brief: "Use the selected source" } });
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
  const bound = s.reserveOperation({ sessionId: "lead", messageId: "assistant-clarified", callId: "clarified-call", agent: "dev", stage: "develop", source: { userMessageId: "ambiguous", ...span(ambiguous) }, intent: {} });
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

test("notification-only consent neither revises the output nor becomes a dispatch source", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "mockup", "Build an interactive mockup");
  const text = "Tell me when the mockup works on Alpha fixture", span = { start: 0, end: text.length, quote: text };
  s.reserveHuman({ sessionId: "lead", messageId: "consent", text, createdAt: 1000 }); s.delivered({ sessionId: "lead", messageId: "consent", origin: "user" });
  s.classify({ sessionId: "lead", messageId: "consent", targetIds: ["fixture-alpha"], intents: [{ kind: "follow_up", requestId: h.ref.requestId, span, notify: { condition: "verified", targetId: "fixture-alpha", span } }] });
  assert.equal(s.readDetail(h.ref).request.requestRevision, 1);
  assert.equal(s.readDetail(h.ref).request.notifyPolicy.sourceSpan.userMessageId, "consent");
  assert.throws(() => s.reserveOperation({ sessionId: "lead", messageId: "assistant", callId: "not-work-consent", agent: "dev", stage: "develop", source: { ...span, userMessageId: "consent" } }), { code: "SOURCE_AMBIGUOUS" });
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
  const opA = reserve(s, a), opB = reserve(s, b, "dev", "develop", [], "call-b");
  const evA = evidence(s, a, opA, "revision", "rev-a", { treeSha: "a".repeat(40) });
  const evB = evidence(s, b, opB, "finding", "finding-b", { text: "Alpha has two rows" });
  const context = s.context({ sessionId: opA.childSessionId });
  assert.deepEqual(context.requests.map((r) => r.request.requestId), [a.ref.requestId]);
  assert.deepEqual(context.delivered.map((r) => r.userMessageId), ["human-a"]);
  assert.deepEqual(context.eligible.evidence.map((r) => r.id), [evA.id]);
  assert.ok(!JSON.stringify(context).includes(evB.id));
  assert.ok(!JSON.stringify(context).includes(opB.attemptId));
  assert.ok(!JSON.stringify(context).includes(b.ref.requestId));
  assert.throws(() => s.scopedEvidence({ sessionId: opA.childSessionId, request: b.ref, requestRevision: 1, ids: [evB.id] }), { code: "not_found" });
});

test("review evidence follows its explicit revision inputs, not a sibling attempt in the same request", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table");
  const dev = reserve(s, h);
  const c1 = evidence(s, h, dev, "revision", "c1", { treeSha: "1".repeat(40) });
  const review = reserve(s, h, "reviewer", "review", [c1.id], "review-c1");
  const finding = evidence(s, h, review, "finding", "finding-c1", { revisionEvidenceId: c1.id, text: "Descending sort is ascending" });
  const independent = reserve(s, h, "astra", "review", [c1.id], "other-review");
  const unrelated = evidence(s, h, independent, "finding", "other-finding", { revisionEvidenceId: c1.id, text: "Different review" });
  const fix = reserve(s, h, "fixer", "develop", [finding.id], "fix");
  const context = s.context({ sessionId: fix.childSessionId });
  assert.deepEqual(new Set(context.eligible.evidence.map((r) => r.id)), new Set([finding.id, c1.id]));
  assert.ok(!JSON.stringify(context).includes(unrelated.id));
  assert.throws(() => s.scopedEvidence({ sessionId: fix.childSessionId, request: h.ref, requestRevision: 1, ids: [unrelated.id] }), { code: "not_found" });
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
test("the resumed lead can select C1 findings, fix inputs and explicit C2 resolutions entirely from durable context", (t) => {
  const w = world(t); let s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build and review the table");
  const dev1 = reserve(s, h);
  const c1 = evidence(s, h, dev1, "revision", "c1", { treeSha: "1".repeat(40), dirty: false }); finish(s, dev1);
  const reviewer1 = reserve(s, h, "reviewer", "review", [c1.id], "review-c1");
  const finding = evidence(s, h, reviewer1, "finding", "finding-c1", { revisionEvidenceId: c1.id, text: "Descending sort is ascending" });
  const review1 = evidence(s, h, reviewer1, "review", "review-c1", { revisionEvidenceId: c1.id, reviewedTreeShaBefore: "1".repeat(40), reviewedTreeShaAfter: "1".repeat(40), verdict: "changes-required", findingEvidenceIds: [finding.id], resolvedFindingEvidenceIds: [] }); finish(s, reviewer1);
  s.successor("lead", "resumed-lead"); s = w.reopen();
  const context = s.context({ sessionId: "resumed-lead" });
  const open = context.eligible.findings.find((f) => f.status === "open");
  assert.equal(open.id, finding.id);
  const inputReview = context.eligible.evidence.find((e) => e.kind === "review" && e.payload.findingEvidenceIds.includes(open.id));
  const source = context.requests[0].sourceSpans[0];
  const dev2 = s.reserveOperation({ sessionId: "resumed-lead", messageId: "assistant-2", callId: "fix", agent: "dev", stage: "develop", source, inputEvidenceIds: [inputReview.id, open.id] });
  const c2 = evidence(s, h, dev2, "revision", "c2", { treeSha: "2".repeat(40), dirty: false }); finish(s, dev2);
  const review2op = s.reserveOperation({ sessionId: "resumed-lead", messageId: "assistant-3", callId: "re-review", agent: "reviewer", stage: "review", source, inputEvidenceIds: [c2.id, inputReview.id] });
  const review2 = evidence(s, h, review2op, "review", "review-c2", { revisionEvidenceId: c2.id, reviewedTreeShaBefore: "2".repeat(40), reviewedTreeShaAfter: "2".repeat(40), verdict: "approved", findingEvidenceIds: [], resolvedFindingEvidenceIds: [open.id] });
  s = w.reopen();
  const after = s.context({ sessionId: "resumed-lead" });
  assert.equal(after.requests.length, 1);
  assert.equal(after.requests[0].requestRevision, 1, "a fix is not a new human ask revision");
  assert.equal(after.eligible.findings[0].status, "resolved");
  assert.equal(after.eligible.findings[0].resolvedByEvidenceId, review2.id);
  assert.equal(review1.payload.verdict, "changes-required");
});

test("a C2 review cannot close a same-request finding that was not an input to its fix", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table"), dev1 = reserve(s, h);
  const c1 = evidence(s, h, dev1, "revision", "c1", { treeSha: "1".repeat(40), dirty: false }); finish(s, dev1);
  const review = reserve(s, h, "reviewer", "review", [c1.id], "review-c1");
  const f1 = evidence(s, h, review, "finding", "f1", { revisionEvidenceId: c1.id, text: "Fix the descending sort" });
  const f2 = evidence(s, h, review, "finding", "f2", { revisionEvidenceId: c1.id, text: "Fix reload ordering" });
  const r1 = evidence(s, h, review, "review", "r1", { revisionEvidenceId: c1.id, reviewedTreeShaBefore: "1".repeat(40), reviewedTreeShaAfter: "1".repeat(40), verdict: "changes-required", findingEvidenceIds: [f1.id, f2.id] }); finish(s, review);
  const fix = reserve(s, h, "dev", "develop", [f1.id, r1.id], "fix");
  const c2 = evidence(s, h, fix, "revision", "c2", { treeSha: "2".repeat(40), dirty: false }); finish(s, fix);
  const r2 = reserve(s, h, "reviewer", "review", [c2.id, r1.id], "r2");
  assert.throws(() => evidence(s, h, r2, "review", "bad-resolution", { revisionEvidenceId: c2.id, reviewedTreeShaBefore: "2".repeat(40), reviewedTreeShaAfter: "2".repeat(40), verdict: "approved", findingEvidenceIds: [], resolvedFindingEvidenceIds: [f2.id] }), { code: "not_found" });
  assert.ok(s.context({ sessionId: "lead" }).eligible.findings.every((f) => f.status === "open"));
});

test("evidence pages retain the watermark across reconnect and refuse changed, foreign or altered cursors", (t) => {
  const w = world(t); let s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table"), op = reserve(s, h);
  const first = evidence(s, h, op, "milestone", "first");
  const second = evidence(s, h, op, "milestone", "second");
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
  const input = { sessionId: "lead", messageId: "assistant", callId: "first-call", agent: "dev", stage: "develop", source };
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
  assert.throws(() => s.reserveOperation({ ...input, callId: "new-call" }), { code: "OPERATION_PENDING" });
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
  d.exec("PRAGMA user_version=2; CREATE TABLE future_data(value TEXT); INSERT INTO future_data VALUES ('preserve me')");
  d.close();
  const before = readFileSync(newer.path);
  assert.throws(() => newer.store.list(), { code: "unsupported_version" });
  assert.deepEqual(readFileSync(newer.path), before);
});

test("duplicate intake/classification/evidence preserves IDs, source times and the durable watermark", (t) => {
  const w = world(t), s = w.store;
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Make the mockup"), op = reserve(s, h);
  const ev = evidence(s, h, op, "milestone", "observed");
  const before = s.list().projectionRevision;
  s.reserveHuman({ sessionId: "lead", messageId: "human-1", text: h.source.quote, createdAt: 1_000 });
  s.delivered({ sessionId: "lead", messageId: "human-1", origin: "user" });
  const [classified] = s.classify({ sessionId: "lead", messageId: "human-1", intents: [{ kind: "new", title: h.source.quote, span: { start: 0, end: h.source.end, quote: h.source.quote } }] });
  w.now = 5_000;
  assert.equal(evidence(s, h, op, "milestone", "observed").id, ev.id);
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
  assert.throws(() => s.reserveOperation({ sessionId: "lead", messageId: "assistant", callId: "missing-source", agent: "dev", stage: "develop" }), (e) => e.code === "REQUEST_REQUIRED" && /request_context/.test(e.message) && /source/.test(e.message));
  assert.equal(s.context({ sessionId: "lead" }).operations.length, 0);
});

test("the entire scoped context stays within 64 KiB, including duplicate revision/finding categories", (t) => {
  const { store: s } = world(t);
  s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true });
  const h = human(s, "human-1", "Build the table"), op = reserve(s, h);
  evidence(s, h, op, "revision", "large", { treeSha: "a".repeat(40), report: "x".repeat(40_000) });
  const context = s.context({ sessionId: "lead" });
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 64 * 1024);
  assert.equal(context.partial, true);
});

test("enrollment uses registry slugs, never a project title as identity", (t) => {
  const { store: s } = world(t);
  assert.throws(() => s.enroll({ sessionId: "lead", projectSlug: "pilot", enabled: true }), { code: "invalid_input" });
  assert.equal(s.enroll({ sessionId: "lead", projectSlug: PROJECT, enabled: true }).projectSlug, PROJECT);
});

test("a request's project is its own, an explicit project wins over inference and never relabels another project's ask", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "request-labels-"));
  const s = createRequestStore({ path: join(dir, "state.sqlite"), now: () => 10 });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  s.enroll({ sessionId: "lead", projectSlug: "box-0123456789", enabled: true });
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

test("one project per message: a two-ask message labels both requests the same, and conflicting labels mean none", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "request-labels-"));
  const s = createRequestStore({ path: join(dir, "state.sqlite"), now: () => 10 });
  t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
  s.enroll({ sessionId: "lead", projectSlug: "box-0123456789", enabled: true });
  const two = (id, a, b) => {
    const text = "Fix signup\nAdd export";
    s.reserveHuman({ sessionId: "lead", messageId: id, text, createdAt: 10 }); s.delivered({ sessionId: "lead", messageId: id, origin: "user" });
    return s.classify({ sessionId: "lead", messageId: id, intents: [{ kind: "new", title: "Signup", span: { start: 0, end: 10, quote: "Fix signup" }, project: a }, { kind: "new", title: "Export", span: { start: 11, end: 21, quote: "Add export" }, project: b }] })
      .map((r) => s.requestProjects({ projectSlug: "box-0123456789", requestId: r.requestId }));
  };
  assert.deepEqual(two("same", "ronda-0a1b2c3d4e", "ronda-0a1b2c3d4e"), [["box-0123456789", "ronda-0a1b2c3d4e"], ["box-0123456789", "ronda-0a1b2c3d4e"]]);
  assert.deepEqual(two("conflict", "ronda-0a1b2c3d4e", "tenanture-1b2c3d4e5f"), [["box-0123456789"], ["box-0123456789"]], "conflicting projects in one message are normalised to none");
  assert.deepEqual(two("partial", "ronda-0a1b2c3d4e", undefined), [["box-0123456789", "ronda-0a1b2c3d4e"], ["box-0123456789", "ronda-0a1b2c3d4e"]], "the message's one project labels every request from it");
});
