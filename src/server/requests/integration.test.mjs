import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { createRequestStore } from "./store.mjs";
import { createRequestsEngine } from "./engine.mjs";
import { buildHandlers } from "../rpc.mjs";
import { stubRpcDeps } from "../fixtures/rpcStubDeps.mjs";

const PROJECT = "pilot-0123456789";
const MOCKUP = "Make an interactive mockup privately";
const CSV = "Separately give me a CSV and the category finding";
const REVISE = "Revise only the mockup; leave the CSV unchanged";
const F1 = "The interactive mockup is ready.";
const F2 = "Alpha has two rows, more than Beta.";
const F3 = "The revised mockup puts totals first.";
const intent = (text, kind = "new", requestId = null, title = text) => ({ v: 1, intents: [{ kind, span: { start: 0, end: text.length, quote: text }, requestId, title, reason: "Synthetic expected attribution", resolvesIntakeId: null, notify: null }] });

function world(t, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "request-live-"));
  const w = { time: 1000, hints: 0, modelCalls: 0, rows: new Map([["lead", []]]), origins: new Map(), pending: new Map(), proofs: new Map(), modelPackets: [], errors: [] };
  const now = () => w.time;
  let service, store;
  const canonical = (sid) => w.rows.get(sid) ?? [];
  const oc = {
    listMessagesSince: async (sid, { after, max }) => {
      const messages = canonical(sid).filter((m) => !after || m.info.time.created > after.at || m.info.time.created === after.at && m.info.id > after.id).slice(0, max);
      return { messages, records: messages.map((m) => ({ id: m.info.id, type: m.info.role, createdAt: m.info.time.created, toolCallIds: m.parts.filter((p) => p.type === "tool").map((p) => p.callID) })), hasMore: false, olderNotRead: false };
    },
    getMessage: async (sid, id) => canonical(sid).find((m) => m.info.id === id) ?? null,
    sendPrompt: async (input) => {
      const id = input.messageID;
      await service.beforePrompt({ sessionId: input.sessionId, messageId: id, text: input.text, origin: input.origin, mayRecord: !w.origins.has(id) });
      w.pending.set(id, input);
      if (input.origin === "user") w.origins.set(id, { sessionID: input.sessionId, origin: "user" });
      await service.afterPrompt({ sessionId: input.sessionId, messageId: id, origin: input.origin, mayRecord: true, outcome: "accepted" });
    },
    ...over.oc,
  };
  async function generate({ instruction }) {
    w.modelCalls++;
    const p = JSON.parse(instruction.split("PACKET=")[1]); w.modelPackets.push(p);
    if (over.generate) return over.generate(p);
    if (p.source.userMessageId) {
      if (p.source.text === REVISE) return JSON.stringify(intent(REVISE, "revise", p.candidates.find((r) => r.sourceSpans[0].userMessageId === "h1").request.requestId));
      if (p.source.text === "Thanks" || p.source.text === "why?") return JSON.stringify(intent(p.source.text, "follow_up", null, null));
      return JSON.stringify(intent(p.source.text));
    }
    const quote = p.source.parts[0].text;
    const human = quote === F2 ? "h2" : quote === F3 ? "h3" : "h1";
    const selected = p.requests.find((r) => r.userSources[0].userMessageId === human);
    const receiptId = quote === F2 ? "csv" : quote === F3 ? "mockup-v2" : "mockup";
    return JSON.stringify({ v: 1, answers: selected ? [{ request: selected.request, requestRevision: selected.requestRevision, findings: [{ partId: p.source.parts[0].partId, start: 0, end: quote.length, quote }], receiptIds: p.receipts.filter((r) => r.id === receiptId).map((r) => r.id), coverage: "answer" }] : [], unassignedReceiptIds: p.receipts.filter((r) => r.id !== receiptId).map((r) => r.id) });
  }
  function open() {
    store = createRequestStore({ path: join(dir, "requests", "state.sqlite"), now, onCommit: () => w.hints++ });
    service = createRequestsEngine({ store, oc, origins: { getRecord: (id) => w.origins.get(id) }, registry: { get: async (slug) => slug === PROJECT ? { slug } : null }, classifySession: async () => "led", resolveWriter: async () => ({ providerID: "fixture", modelID: "scripted" }), generate, now, hint: () => w.hints++, warn: (...e) => w.errors.push(e) });
    if (over.adapters) service.registerAdapters(over.adapters);
    w.service = service; w.store = store;
    w.handlers = buildHandlers(stubRpcDeps({ oc, requests: service }));
  }
  open();
  w.reopen = async () => { await service.idle(); service.stop(); store.close(); open(); await service.reconnect(); };
  w.deliver = async (id, sid = "lead") => {
    const p = w.pending.get(id); w.time += 100;
    const row = { info: { id, role: "user", time: { created: w.time } }, parts: [{ type: "text", id: `${id}:text`, text: p.text }] };
    w.rows.set(sid, [...canonical(sid), row]); w.pending.delete(id);
    await service.observeRaw({ type: "session.inbox.delivered", data: { sessionID: sid, inboxID: id } });
  };
  w.answer = async (id, text, sid = "lead") => { w.time += 100; w.rows.set(sid, [...canonical(sid), { info: { id, role: "assistant", time: { created: w.time, completed: w.time + 1 } }, parts: [{ id: `${id}:text`, type: "text", text }, ...(w.proofs.get(id) ?? []).map((callID) => ({ type: "tool", tool: "send_file", callID, state: { status: "completed", input: {} } }))] }]); await service.observeRaw({ type: "session.execution.succeeded", data: { sessionID: sid } }); };
  w.receipt = (id, mid, mime = "text/html") => {
    w.proofs.set(mid, [...(w.proofs.get(mid) ?? []), `call-${id}`]);
    return service.registerReceipt({ id, producer: { sessionId: "lead", messageId: mid, callId: `call-${id}`, attemptId: null, executionId: null }, kind: "file", label: id, mime, size: 12, sha256: (id === "csv" ? "b" : "a").repeat(64), createdAt: w.time, expiresAt: w.time + 86400000, availability: "available", checkedAt: null });
  };
  t.after(async () => { await service.idle(); service.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return w;
}

test("ordinary RPC chat creates two overlapping requests, bundles receipts/findings, revises only one and rehydrates without another reply", async (t) => {
  const w = world(t);
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "enroll" });
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: MOCKUP, messageID: "h1" });
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: CSV, messageID: "h2", delivery: "steer" });
  await w.service.idle();
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests.length, 0, "accepted is not delivered");
  await w.deliver("h1"); await w.deliver("h2");
  await w.receipt("mockup", "a1"); await w.answer("a1", F1);
  await w.receipt("csv", "a2", "text/csv"); await w.answer("a2", F2);
  const read = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(read.requests.length, 2);
  const mockup = read.requests.find((r) => r.source.span.userMessageId === "h1");
  const csv = read.requests.find((r) => r.source.span.userMessageId === "h2");
  assert.equal(mockup.currentAnswer.finding, F1);
  assert.deepEqual(mockup.currentAnswer.artifacts.map((r) => r.id), ["mockup"]);
  assert.equal(csv.currentAnswer.finding, F2);
  assert.equal(csv.currentAnswer.artifacts[0].sha256, "b".repeat(64));
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: REVISE, messageID: "h3" }); await w.deliver("h3");
  const pending = await w.handlers["requests:detail"]({ request: mockup.request });
  assert.equal(pending.request.requestRevision, 2);
  assert.equal(pending.request.currentAnswer, null);
  await w.receipt("mockup-v2", "a3"); await w.answer("a3", F3);
  const before = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  const count = w.modelCalls;
  await w.reopen();
  const after = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.deepEqual(after.requests, before.requests);
  assert.equal(w.modelCalls, count, "reconnect replays accepted outputs, not another model call");
  assert.equal(after.requests.find((r) => r.request.requestId === csv.request.requestId).currentAnswer.artifacts[0].sha256, "b".repeat(64));
  assert.equal(after.requests.find((r) => r.request.requestId === mockup.request.requestId).currentAnswer.finding, F3);
  assert.ok(w.hints > 0);
  assert.deepEqual(w.errors, []);
});

test("cancelled, app-generated and unknown-origin input creates no request and never stalls later ordinary chat", async (t) => {
  const w = world(t);
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: MOCKUP, messageID: "cancelled" });
  await w.service.observeRaw({ type: "session.inbox.cancelled", data: { sessionID: "lead", inboxID: "cancelled" } }); w.pending.delete("cancelled");
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: "Generated plan", messageID: "generated", appGenerated: true }); await w.deliver("generated");
  w.time += 100;
  w.rows.get("lead").push({ info: { id: "unknown", role: "user", time: { created: w.time } }, parts: [{ type: "text", id: "unknown:text", text: "An unproven message" }] });
  await w.service.reconnect();
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests.length, 0);
  assert.equal(w.modelCalls, 0);
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: MOCKUP, messageID: "h1" }); await w.deliver("h1");
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests.length, 1);
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: "Thanks", messageID: "thanks" }); await w.deliver("thanks");
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests.length, 1);
});

test("an incomplete timeline holds its checkpoint; reconnect repairs it and a failed refresh retains the request", async (t) => {
  let gap = true, failed = false, w;
  w = world(t, { oc: { listMessagesSince: async (sid, { after, max }) => {
    if (failed) throw new Error("private filesystem diagnostic must not reach UI");
    const messages = (w?.rows.get(sid) ?? []).filter((m) => !after || m.info.time.created > after.at).slice(0, max);
    return { messages, records: messages.map((m) => ({ id: m.info.id, type: m.info.role, createdAt: m.info.time.created, toolCallIds: [] })), hasMore: false, olderNotRead: gap };
  } } });
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: MOCKUP, messageID: "h1" }); await w.deliver("h1");
  assert.equal(w.store.checkpoint("lead").after, null);
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).tracking.state, "partial");
  gap = false; await w.service.reconnect();
  const good = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(good.requests.length, 1);
  assert.equal(good.tracking.state, "current");
  failed = true; await w.service.reconnect();
  const stale = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.deepEqual(stale.requests, good.requests);
  assert.equal(stale.tracking.state, "error");
  assert.equal(stale.tracking.message, "Couldn't refresh — showing the last report");
});

test("agent context is fresh and requires the actual live empty-input request_context call", async (t) => {
  const w = world(t);
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: MOCKUP, messageID: "h1" }); await w.deliver("h1");
  const input = { sessionID: "lead", messageID: "context-call", callID: "actual-call" };
  await assert.rejects(w.service.agentContext(input), { code: "NOT_BOUND" });
  w.rows.get("lead").push({ info: { id: "context-call", role: "assistant", time: { created: ++w.time } }, parts: [{ type: "tool", tool: "request_context", callID: "actual-call", state: { status: "running", input: {} } }] });
  const context = await w.service.agentContext(input);
  assert.equal(context.requests.length, 1);
  assert.equal(context.delivered[0].userMessageId, "h1");
  await assert.rejects(w.service.agentContext({ ...input, callID: "forged" }), { code: "NOT_BOUND" });
  await assert.rejects(w.service.agentContext({ ...input, projectSlug: "foreign" }), { code: "invalid_input" });
});

test("a malformed model result cannot attach an answer or receipt to a sibling request", async (t) => {
  const w = world(t, { generate: async (p) => p.source.userMessageId ? JSON.stringify(intent(p.source.text)) : JSON.stringify({ v: 1, answers: [{ request: { projectSlug: "foreign-0123456789", requestId: "not-issued" }, requestRevision: 1, findings: [{ partId: p.source.parts[0].partId, start: 0, end: F1.length, quote: F1 }], receiptIds: ["mockup"], coverage: "answer" }], unassignedReceiptIds: [] }) });
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: MOCKUP, messageID: "h1" }); await w.deliver("h1");
  await w.receipt("mockup", "a1"); await w.answer("a1", F1);
  const read = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(read.requests.length, 1);
  assert.equal(read.requests[0].currentAnswer, null);
  assert.equal(read.tracking.state, "error");
  await assert.rejects(w.service.registerReceipt({ id: "foreign", producer: { sessionId: "foreign-child", messageId: "a", callId: "c", attemptId: null, executionId: null }, kind: "file", label: "foreign", mime: "text/html", size: 1, sha256: "c".repeat(64), createdAt: w.time, expiresAt: null }), { code: "NOT_BOUND" });
});

test("a slow attribution model cannot block an ordinary overlapping steer send", async (t) => {
  let release, entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const reply = new Promise((resolve) => { release = resolve; });
  const w = world(t, { generate: async (p) => { entered(); return reply; } });
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: MOCKUP, messageID: "h1" });
  const processing = w.deliver("h1"); await started;
  let accepted = false;
  const steer = w.handlers["opencode:prompt"]({ sessionId: "lead", text: CSV, messageID: "h2", delivery: "steer" }).then(() => { accepted = true; });
  try { await tick(); assert.equal(accepted, true, "chat must not await the bookkeeping model"); }
  finally { release(JSON.stringify(intent(MOCKUP))); await processing; await steer; }
  assert.ok(w.pending.has("h2"));
});

test("a private receipt from an earlier tool step joins the final finding through canonical membership, retaining its original producer", async (t) => {
  const w = world(t);
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: MOCKUP, messageID: "h1" }); await w.deliver("h1");
  await w.receipt("mockup", "tool-message");
  w.time += 100;
  w.rows.get("lead").push({ info: { id: "tool-message", role: "assistant", parentID: "a deliberately untrusted mapper parent", time: { created: w.time, completed: w.time + 1 } }, parts: [{ type: "tool", tool: "send_file", callID: "call-mockup", state: { status: "completed", input: {} } }] });
  await w.service.observeRaw({ type: "session.step.ended", data: { sessionID: "lead" } });
  await w.answer("final-finding", F1);
  const read = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(read.requests[0].currentAnswer.finding, F1);
  assert.equal(read.requests[0].currentAnswer.artifacts[0].producer.messageId, "tool-message");
  assert.equal(read.requests[0].currentAnswer.sources[0].messageId, "final-finding");
});

test("reconnect rereads unfinished assistant IDs instead of losing their later completion behind a bookmark", async (t) => {
  const w = world(t);
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: MOCKUP, messageID: "h1" }); await w.deliver("h1");
  const row = { info: { id: "streaming", role: "assistant", time: { created: ++w.time } }, parts: [{ id: "streaming:text", type: "text", text: "not complete" }] };
  w.rows.get("lead").push(row);
  await w.service.observeRaw({ type: "session.step.ended", data: { sessionID: "lead" } });
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests[0].currentAnswer, null);
  row.parts[0].text = F1; row.info.time.completed = ++w.time;
  await w.service.reconnect();
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests[0].currentAnswer?.finding, F1);
});

test("an admitted successor retains enrollment, its actual source and scoped history while tracking is off", async (t) => {
  const w = world(t);
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  await w.service.successor("lead", "successor");
  // The intake is reserved on the old chat; the normal admission owner sends
  // it to the recorded successor without changing its message identity.
  const input = w.service.reserveSend({ sessionId: "lead", text: MOCKUP, messageID: "h1", origin: "user" });
  await w.handlers["opencode:prompt"]({ ...input, sessionId: "successor" }); await w.deliver("h1", "successor");
  await w.answer("a1", F1, "successor");
  const before = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(before.requests.length, 1);
  assert.equal(before.requests[0].source.sessionId, "successor");
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "foreign" })).tracking.state, "off");
  await w.handlers["requests:enroll"]({ sessionId: "successor", projectSlug: PROJECT, enabled: false, mutationId: "off" });
  const retained = await w.handlers["requests:conversation"]({ sessionId: "successor" });
  assert.equal(retained.tracking.state, "off");
  assert.deepEqual(retained.requests, before.requests);
  assert.equal((await w.handlers["requests:detail"]({ request: before.requests[0].request })).request.currentAnswer.finding, F1);
  const foreign = await w.handlers["requests:conversation"]({ sessionId: "foreign" });
  assert.deepEqual(foreign.requests, []);
  assert.equal(foreign.tracking.state, "off");
  await assert.rejects(w.handlers["requests:detail"]({ request: { ...before.requests[0].request, projectSlug: "foreign-0123456789" } }), { code: "not_found" });
});

test("public list pagination pins its scope and watermark, and expired receipt metadata remains readable", async (t) => {
  const w = world(t);
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  for (const [id, text] of [["h1", MOCKUP], ["h2", CSV]]) { await w.handlers["opencode:prompt"]({ sessionId: "lead", text, messageID: id }); await w.deliver(id); }
  const first = await w.handlers["requests:list"]({ projectSlug: PROJECT, limit: 1 });
  const second = await w.handlers["requests:list"]({ projectSlug: PROJECT, limit: 1, cursor: first.nextCursor });
  assert.equal(first.projectionRevision, second.projectionRevision);
  assert.equal(first.asOf, second.asOf);
  assert.notEqual(first.requests[0].request.requestId, second.requests[0].request.requestId);
  assert.equal(second.nextCursor, null);
  await assert.rejects(w.handlers["requests:list"]({ projectSlug: "foreign-0123456789", limit: 1, cursor: first.nextCursor }), { code: "stale_cursor" });
  await w.receipt("mockup", "a1"); await w.answer("a1", F1);
  await assert.rejects(w.handlers["requests:list"]({ projectSlug: PROJECT, limit: 1, cursor: first.nextCursor }), { code: "stale_cursor" });
  w.time += 86400001;
  const expired = (await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests.find((r) => r.source.span.userMessageId === "h1").currentAnswer;
  assert.equal(expired.finding, F1);
  assert.equal(expired.artifacts[0].availability, "expired");
  assert.equal(expired.artifacts[0].checkedAt, null);
});

test("one reconnect page retains the earlier answer before applying a later delivered human revision", async (t) => {
  const w = world(t);
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  await w.service.idle();
  for (const id of ["h1", "h3"]) w.origins.set(id, { sessionID: "lead", origin: "user" });
  w.rows.set("lead", [
    { info: { id: "h1", role: "user", time: { created: 1100 } }, parts: [{ type: "text", id: "h1:text", text: MOCKUP }] },
    { info: { id: "a1", role: "assistant", time: { created: 1200, completed: 1201 } }, parts: [{ type: "text", id: "a1:text", text: F1 }] },
    { info: { id: "h3", role: "user", time: { created: 1300 } }, parts: [{ type: "text", id: "h3:text", text: REVISE }] },
    { info: { id: "a3", role: "assistant", time: { created: 1400, completed: 1401 } }, parts: [{ type: "text", id: "a3:text", text: F3 }] },
  ]);
  w.time = 1500;
  await w.service.reconnect();
  const read = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(read.requests.length, 1);
  assert.equal(read.requests[0].requestRevision, 2);
  assert.equal(read.requests[0].currentAnswer.finding, F3);
  const history = await w.handlers["requests:history"]({ request: read.requests[0].request });
  assert.deepEqual(history.items.map((a) => [a.requestRevision, a.finding]), [[1, F1], [2, F3]]);
});

test("an ambiguous ordinary revision stays unassigned until clarification selects the mockup, retains both spans and resolves once across reopen", async (t) => {
  const ambiguous = "Make it sort totals first", clarification = "By it I mean the interactive mockup, not the CSV";
  let issuedIntake;
  const w = world(t, { generate: async (p) => {
    const text = p.source.text;
    if (text === ambiguous) return JSON.stringify(intent(text, "uncertain", null, null));
    if (text === clarification) {
      issuedIntake = p.pendingClarifications[0]?.intakeId;
      const out = intent(text, "revise", p.candidates.find((r) => r.sourceSpans.some((s) => s.userMessageId === "h1")).request.requestId, "Sort mockup totals first");
      out.intents[0].resolvesIntakeId = issuedIntake;
      return JSON.stringify(out);
    }
    return JSON.stringify(intent(text));
  } });
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  for (const [id, text] of [["h1", MOCKUP], ["h2", CSV], ["h3", ambiguous]]) { await w.handlers["opencode:prompt"]({ sessionId: "lead", text, messageID: id }); await w.deliver(id); }
  const unresolved = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(unresolved.tracking.state, "partial");
  assert.deepEqual(unresolved.requests.map((r) => r.requestRevision), [1, 1]);
  assert.equal(w.store.context({ sessionId: "lead" }).delivered.find((s) => s.userMessageId === "h3").classification, "uncertain");
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: clarification, messageID: "h4" }); await w.deliver("h4");
  const resolved = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.ok(issuedIntake, "only the server-issued unresolved intake ID may be selected");
  assert.equal(resolved.tracking.state, "current");
  assert.equal(resolved.requests.length, 2);
  const mockup = resolved.requests.find((r) => r.source.span.userMessageId === "h4"), csv = resolved.requests.find((r) => r.source.span.userMessageId === "h2");
  assert.equal(mockup.requestRevision, 2);
  assert.equal(csv.requestRevision, 1);
  const context = w.store.context({ sessionId: "lead" });
  assert.ok(context.requests.find((r) => r.request.requestId === mockup.request.requestId).sourceSpans.some((s) => s.userMessageId === "h3" && s.quote === ambiguous));
  assert.ok(context.requests.find((r) => r.request.requestId === mockup.request.requestId).sourceSpans.some((s) => s.userMessageId === "h4" && s.quote === clarification));
  assert.equal(context.delivered.find((s) => s.userMessageId === "h3").classification, "resolved");
  const calls = w.modelCalls;
  await w.reopen();
  assert.deepEqual((await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests, resolved.requests);
  assert.equal(w.modelCalls, calls);
});

test("completion consent needs an independent source check, follows only its request and target, and never silently inherits across revisions", async (t) => {
  const first = "Build a mockup on Alpha fixture. Tell me when it works on Alpha fixture.";
  const revised = "Revise the mockup to put totals first.";
  const optIn = "For the mockup on Alpha fixture, tell me when it works on Alpha fixture.";
  const reuse = "Revise the mockup again. Use the same notification rule for this revision.";
  const quoted = "Build a CSV. Example text: 'tell me when it works on Alpha fixture'.";
  const w = world(t, { generate: async (p) => {
    if (p.packet) return JSON.stringify({ v: 1, decisions: p.intents.flatMap((i, intentIndex) => i.notify ? [{ intentIndex, confirmed: p.packet.source.text !== quoted, usesPriorPolicy: p.packet.source.text === reuse, reason: "Synthetic independent source assessment" }] : []) });
    const text = p.source.text, existing = p.candidates.find((r) => r.sourceSpans.some((s) => s.userMessageId === "h1"));
    const kind = text === revised || text === reuse ? "revise" : text === optIn ? "follow_up" : "new";
    const out = intent(text, kind, kind === "new" ? null : existing.request.requestId, kind === "follow_up" ? null : "Requested output");
    if ([first, optIn, reuse, quoted].includes(text)) {
      const quote = text === reuse ? "Use the same notification rule for this revision." : text === first ? "Tell me when it works on Alpha fixture." : text === optIn ? text : "tell me when it works on Alpha fixture";
      out.intents[0].notify = { condition: "verified", targetId: "fixture-alpha", span: { start: text.indexOf(quote), end: text.indexOf(quote) + quote.length, quote } };
    }
    return JSON.stringify(out);
  } });
  w.service.registerAdapters({ delivery: { listTargets: () => [{ targetId: "fixture-alpha", name: "Alpha fixture", environment: "test" }, { targetId: "fixture-beta", name: "Beta fixture", environment: "test" }] } });
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  const send = async (id, text) => { await w.handlers["opencode:prompt"]({ sessionId: "lead", text, messageID: id }); await w.deliver(id); };
  await send("h1", first);
  let list = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(list.requests.length, 1);
  const request = list.requests[0].request;
  let policy = (await w.handlers["requests:detail"]({ request })).request.notifyPolicy;
  assert.equal(policy.enabled, true);
  assert.equal(policy.targetId, "fixture-alpha");
  assert.equal(policy.requestRevision, 1);
  assert.equal(policy.sourceSpan.userMessageId, "h1");
  await send("h2", revised);
  assert.equal((await w.handlers["requests:detail"]({ request })).request.notifyPolicy, null, "new revisions do not inherit old opt-in");
  await send("h3", optIn);
  policy = (await w.handlers["requests:detail"]({ request })).request.notifyPolicy;
  assert.equal(policy.requestRevision, 2, "notification-only instructions never revise the requested output");
  assert.equal(policy.sourceSpan.userMessageId, "h3");
  await send("h4", reuse);
  policy = (await w.handlers["requests:detail"]({ request })).request.notifyPolicy;
  assert.equal(policy.requestRevision, 3);
  assert.equal(policy.sourceSpan.userMessageId, "h4");
  assert.equal(policy.targetId, "fixture-alpha");
  await send("h5", quoted);
  list = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(list.requests.length, 2);
  const csv = list.requests.find((r) => r.source.span.userMessageId === "h5");
  assert.equal((await w.handlers["requests:detail"]({ request: csv.request })).request.notifyPolicy, null, "substring equality or a model nomination is not independent consent");
  assert.equal((await w.handlers["requests:detail"]({ request })).request.notifyPolicy.requestRevision, 3);
  const calls = w.modelCalls;
  await w.reopen();
  assert.equal(w.modelCalls, calls, "accepted consent assessments replay without new model calls");
  assert.deepEqual((await w.handlers["requests:detail"]({ request })).request.notifyPolicy, policy);
});

test("accepted intent and independent consent outputs survive an isolated pre-application failure without another model call or duplicate request", async (t) => {
  const text = "Build a mockup on Alpha fixture and tell me when it works on Alpha fixture.";
  const targets = [{ targetId: "fixture-alpha", name: "Alpha fixture", environment: "test" }, { targetId: "fixture-beta", name: "Beta fixture", environment: "test" }];
  const w = world(t, { adapters: { delivery: { listTargets: () => targets } }, generate: async (p) => {
    if (p.packet) return JSON.stringify({ v: 1, decisions: [{ intentIndex: 0, confirmed: true, usesPriorPolicy: false, reason: "Synthetic explicit scoped instruction" }] });
    const out = intent(text, "new", null, "Mockup on Alpha");
    out.intents[0].notify = { condition: "verified", targetId: "fixture-alpha", span: { start: 0, end: text.length, quote: text } };
    return JSON.stringify(out);
  } });
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  const classify = w.store.classify;
  w.store.classify = () => { throw new Error("isolated pre-application failure"); };
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text, messageID: "h1" }); await w.deliver("h1");
  assert.equal(w.modelCalls, 2);
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests.length, 0);
  w.store.classify = classify; w.time += 5001;
  targets.reverse(); // Registry read ordering is not a new human instruction.
  await w.reopen();
  const read = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(read.requests.length, 1);
  assert.equal(w.modelCalls, 2, "both accepted outputs must be reused after reopening");
  assert.equal(read.requests[0].requestRevision, 1);
  assert.equal((await w.handlers["requests:detail"]({ request: read.requests[0].request })).request.notifyPolicy.targetId, "fixture-alpha");
});

test("an ambiguous notification is clarified using both delivered human spans without revising work or authorizing a dispatch", async (t) => {
  const ambiguous = "Notify me when it works.", clarification = "I meant the interactive mockup on Alpha fixture.";
  let confirmed = false;
  const w = world(t, { adapters: { delivery: { listTargets: () => [{ targetId: "fixture-alpha", name: "Alpha fixture", environment: "test" }] } }, generate: async (p) => {
    if (p.packet) return JSON.stringify({ v: 1, decisions: [{ intentIndex: 0, confirmed, usesPriorPolicy: false, reason: "Independent assessment of original notification plus current clarification" }] });
    if (p.source.text === ambiguous) return JSON.stringify(intent(ambiguous, "uncertain", null, null));
    if (p.source.text === clarification) {
      const requestId = p.candidates.find((c) => c.sourceSpans.some((s) => s.userMessageId === "h1")).request.requestId;
      const out = intent(clarification, "follow_up", requestId, null);
      out.intents[0].resolvesIntakeId = p.pendingClarifications[0].intakeId;
      out.intents[0].notify = { condition: "verified", targetId: "fixture-alpha", span: { start: 0, end: clarification.length, quote: clarification } };
      return JSON.stringify(out);
    }
    return JSON.stringify(intent(p.source.text));
  } });
  await w.handlers["requests:enroll"]({ sessionId: "lead", projectSlug: PROJECT, enabled: true, mutationId: "e" });
  const send = async (id, text) => { await w.handlers["opencode:prompt"]({ sessionId: "lead", text, messageID: id }); await w.deliver(id); };
  await send("h1", MOCKUP); await send("h2", CSV); await send("h3", ambiguous);
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).tracking.state, "partial");
  assert.equal(w.store.pendingClarifications("lead").length, 1);
  await send("h4", clarification);
  const unconfirmed = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(unconfirmed.tracking.state, "partial", "a declined assessment must leave the original intake unassigned, not an error or consent");
  assert.equal((await w.handlers["requests:detail"]({ request: unconfirmed.requests.find((r) => r.source.span.userMessageId === "h1").request })).request.notifyPolicy, null);
  confirmed = true;
  await send("h5", clarification);
  const read = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.equal(read.requests.length, 2);
  assert.equal(read.tracking.state, "current");
  assert.deepEqual(read.requests.map((r) => r.requestRevision), [1, 1]);
  const mockup = read.requests.find((r) => r.source.span.userMessageId === "h1");
  const policy = (await w.handlers["requests:detail"]({ request: mockup.request })).request.notifyPolicy;
  assert.equal(policy.enabled, true);
  assert.deepEqual(policy.sourceSpan, { userMessageId: "h3", start: 0, end: ambiguous.length, quote: ambiguous });
  assert.deepEqual(policy.clarificationSpan, { userMessageId: "h5", start: 0, end: clarification.length, quote: clarification });
  assert.throws(() => w.store.reserveOperation({ sessionId: "lead", messageId: "assistant", callId: "not-a-work-source", agent: "dev", stage: "develop", source: policy.sourceSpan }), { code: "SOURCE_AMBIGUOUS" });
  const calls = w.modelCalls;
  await w.reopen();
  assert.equal(w.modelCalls, calls);
  assert.deepEqual((await w.handlers["requests:detail"]({ request: mockup.request })).request.notifyPolicy, policy);
});
