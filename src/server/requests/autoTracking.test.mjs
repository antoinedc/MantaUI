// Automatic request tracking: every human ask in every ordinary conversation is
// tracked from its first message, with the project taken from the session's own
// folder on the box. No client call, setting or selection is involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestsEngine, excerpt, unfence } from "./engine.mjs";
import { createScopeResolver } from "./scope.mjs";
import { buildHandlers } from "../rpc.mjs";
import { stubRpcDeps } from "../fixtures/rpcStubDeps.mjs";
import { createIdentityResolver, createProjectRegistry, emptyRegistry } from "../knowledge/identity.mjs";
import { execGitRunner, makeRepo, tmpDir } from "../knowledge/testHelpers.mjs";

const intent = (text) => ({ v: 1, intents: [{ kind: "new", span: { start: 0, end: text.length, quote: text }, requestId: null, title: text, reason: "synthetic", resolvesIntakeId: null, notify: null }] });

async function world(t, { classify = () => "human", directories = {}, identify, trackWaitMs, scopeGate = null, fence = false, script = null, listProjects } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "request-auto-"));
  const git = execGitRunner();
  const registry = createProjectRegistry({ resolver: createIdentityResolver({ git, cacheMs: 0 }), load: async () => emptyRegistry(), save: async () => {} });
  const w = { time: 1000, modelCalls: 0, rows: new Map(), origins: new Map(), pending: new Map(), errors: [], directories, classify, identifyFails: false };
  const now = () => w.time;
  const canonical = (sid) => w.rows.get(sid) ?? [];
  const oc = {
    listMessagesSince: async (sid, { after, max }) => {
      const messages = canonical(sid).filter((m) => !after || m.info.time.created > after.at || (m.info.time.created === after.at && m.info.id > after.id)).slice(0, max);
      return { messages, records: messages.map((m) => ({ id: m.info.id, type: m.info.role, createdAt: m.info.time.created, toolCallIds: [] })), hasMore: false, olderNotRead: false };
    },
    getMessage: async (sid, id) => canonical(sid).find((m) => m.info.id === id) ?? null,
    readSession: async (sid) => (w.directories[sid] ? { state: "found", session: { id: sid, directory: w.directories[sid] } } : { state: "missing" }),
    // Mirrors opencode.mjs observeRequest: bookkeeping failures never fail the send, they invalidate the tracking read.
    sendPrompt: async (input) => {
      const id = input.messageID ?? `msg_${w.pending.size}_${input.text.length}`;
      const fact = { sessionId: input.sessionId, messageId: id, text: input.text, origin: input.origin, mayRecord: true };
      const observe = async (method, extra = {}) => { try { await w.service[method]({ ...fact, ...extra }); } catch (e) { w.service.onError(fact, e); } };
      await observe("beforePrompt");
      w.pending.set(id, input);
      if (input.origin === "user") w.origins.set(id, { sessionID: input.sessionId, origin: "user" });
      await observe("afterPrompt", { outcome: "accepted" });
      return { id };
    },
  };
  const scope = createScopeResolver({ conversationKind: async (sid) => { await scopeGate; return w.classify(sid); }, readSession: (sid) => oc.readSession(sid), identify: async (d) => (w.identifyFails ? null : (identify ?? ((x) => registry.identify(x)))(d)) });
  let store, service;
  const open = () => {
    store = createRequestStore({ path: join(dir, "requests", "state.sqlite"), now });
    service = createRequestsEngine({ store, oc, origins: { getRecord: (id) => w.origins.get(id) }, resolveScope: scope, trackWaitMs, listProjects, classifySession: async (sid) => (w.classify(sid) === "human" ? "led" : "not-led"), resolveWriter: async () => ({ providerID: "fixture", modelID: "scripted" }),
      generate: async ({ instruction }) => { w.modelCalls++; const p = JSON.parse(instruction.split("PACKET=")[1]); const out = script && p.source.userMessageId ? JSON.stringify(script(p)) : p.source.userMessageId ? JSON.stringify(intent(p.source.text)) : JSON.stringify({ v: 1, answers: [], unassignedReceiptIds: [] }); return fence ? "```json\n" + out + "\n```" : out; },
      now, warn: (...e) => w.errors.push(e) });
    w.service = service; w.store = store; w.handlers = buildHandlers(stubRpcDeps({ oc, requests: service }));
  };
  open();
  w.reopen = async () => { await service.idle(); service.stop(); store.close(); open(); await service.reconnect(); await service.idle(); };
  w.deliver = async (id, sid) => {
    const p = w.pending.get(id); w.time += 100;
    w.rows.set(sid, [...canonical(sid), { info: { id, role: "user", time: { created: w.time } }, parts: [{ type: "text", id: `${id}:text`, text: p.text }] }]); w.pending.delete(id);
    await service.observeRaw({ type: "session.inbox.delivered", data: { sessionID: sid, inboxID: id } }); await service.idle();
  };
  w.ask = async (sid, text, id) => { await w.handlers["opencode:prompt"]({ sessionId: sid, text, messageID: id }); await service.idle(); await w.deliver(id, sid); };
  // A finished assistant message (its text parts, plus a tool part that must never reach the attribution model).
  w.reply = async (id, sid, text) => {
    w.time += 100;
    w.rows.set(sid, [...canonical(sid), { info: { id, role: "assistant", time: { created: w.time, completed: w.time + 1 } }, parts: [{ type: "tool", id: `${id}:tool`, callID: `${id}:call`, tool: "bash", state: { status: "completed", output: "TOOL-OUTPUT-SECRET" } }, { type: "text", id: `${id}:text`, text }] }]);
    await service.observeRaw({ type: "session.step.ended", data: { sessionID: sid } }); await service.idle();
  };
  w.registry = registry; w.oc = oc;
  t.after(async () => { await service.idle(); service.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return w;
}

async function projects() {
  const alpha = await makeRepo({ remote: "https://github.com/acme/alpha.git" });
  const beta = await makeRepo({ remote: "https://github.com/acme/beta.git" });
  const personal = await tmpDir("request-personal-");
  return { alpha, beta, personal };
}

test("a cold first ask in two projects and a projectless chat is tracked with no enrollment call, each in its own project", async (t) => {
  const { alpha, beta, personal } = await projects();
  const w = await world(t, { directories: { sA: alpha, sB: beta, sP: personal } });
  assert.equal(w.handlers["requests:enroll"], undefined, "there is no enrollment channel to call");
  assert.equal(w.store.sessions({ enabledOnly: false }).length, 0, "nothing is tracked before a human sends something");
  for (const read of [await w.handlers["requests:list"]({ projectSlug: null }), await w.handlers["requests:conversation"]({ sessionId: "sA" })]) {
    assert.deepEqual([read.requests.length, read.tracking], [0, { state: "current", message: null }], "a conversation nobody has asked in yet is not reported as tracking off");
  }

  await w.ask("sA", "Make a landing page for Alpha", "hA");
  await w.ask("sB", "Export the Beta numbers as CSV", "hB");
  await w.ask("sP", "Remind me what to buy", "hP");

  const a = await w.handlers["requests:conversation"]({ sessionId: "sA" });
  const b = await w.handlers["requests:conversation"]({ sessionId: "sB" });
  const p = await w.handlers["requests:conversation"]({ sessionId: "sP" });
  assert.deepEqual([a.requests.length, b.requests.length, p.requests.length], [1, 1, 1]);
  const slug = (r) => r.requests[0].request.projectSlug;
  assert.equal(slug(a), (await w.registry.lookup(alpha)).slug);
  assert.equal(slug(b), (await w.registry.lookup(beta)).slug);
  assert.equal(slug(p), (await w.registry.lookup(personal)).slug, "a chat outside any repository is tracked under the box project");
  assert.equal(new Set([slug(a), slug(b), slug(p)]).size, 3);
  assert.equal(a.tracking.state, "current");

  // No cross-project leak: a project's list holds only its own asks; the Fleet-wide list holds all three.
  assert.deepEqual((await w.handlers["requests:list"]({ projectSlug: slug(a) })).requests.map((r) => r.source.span.quote), ["Make a landing page for Alpha"]);
  assert.deepEqual((await w.handlers["requests:list"]({ projectSlug: slug(b) })).requests.map((r) => r.source.span.quote), ["Export the Beta numbers as CSV"]);
  assert.equal((await w.handlers["requests:list"]({ projectSlug: null })).requests.length, 3);
  assert.deepEqual((await w.handlers["requests:conversation"]({ sessionId: "sA" })).requests.map((r) => r.source.span.quote), ["Make a landing page for Alpha"]);
  assert.deepEqual(w.errors, []);
});

test("an existing conversation is tracked from its next human message without replaying earlier history", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { old: alpha } });
  w.time = 5000;
  w.rows.set("old", [{ info: { id: "earlier", role: "user", time: { created: 100 } }, parts: [{ type: "text", id: "e:t", text: "An ask from before tracking existed" }] }]);
  w.origins.set("earlier", { sessionID: "old", origin: "user" });
  await w.service.reconnect(); await w.service.idle();
  assert.equal(w.store.sessions({ enabledOnly: false }).length, 0, "a sweep never adopts an untracked conversation");

  await w.ask("old", "Now add a footer", "now");
  const read = await w.handlers["requests:conversation"]({ sessionId: "old" });
  assert.deepEqual(read.requests.map((r) => r.source.span.quote), ["Now add a footer"]);
  assert.equal(w.modelCalls, 1, "one attribution call, for the new message only");
});

test("a writer that wraps its JSON in a Markdown code fence is still read: the ask becomes a request on the first try", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { s: alpha }, fence: true });
  await w.ask("s", "Now add a footer", "m1");
  const read = await w.handlers["requests:conversation"]({ sessionId: "s" });
  assert.deepEqual(read.requests.map((r) => r.source.span.quote), ["Now add a footer"]);
  assert.equal(read.tracking.state, "current");
  assert.equal(w.modelCalls, 1, "read on the first call, no retries");
});

test("unfence strips exactly one surrounding fence and leaves anything else to the strict parse", () => {
  assert.equal(unfence("```json\n{\"v\":1}\n```"), "{\"v\":1}");
  assert.equal(unfence("```\n{\"v\":1}\n```\n"), "{\"v\":1}");
  assert.equal(unfence("{\"v\":1}"), "{\"v\":1}");
  assert.equal(unfence("Here:\n```json\n{}\n```"), "Here:\n```json\n{}\n```");
});

test("a new conversation in an already-registered project joins that project", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { one: alpha, two: alpha } });
  await w.ask("one", "First chat ask", "h1");
  await w.ask("two", "Second chat ask", "h2");
  const slugs = (await w.handlers["requests:list"]({ projectSlug: null })).requests.map((r) => r.request.projectSlug);
  assert.equal(slugs.length, 2);
  assert.equal(new Set(slugs).size, 1);
});

test("internal and unproven messages never become asks or open tracking", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { job: alpha, lead: alpha, internal: alpha } });
  w.classify = (sid) => (sid === "lead" ? "human" : "machine");
  // A background job's or any other non-conversation session never opens tracking, even for typed text.
  await w.ask("job", "Typed into a live background job", "typed-job");
  await w.ask("internal", "Typed into an internal conversation", "typed-internal");
  // A job result, a scheduled follow-up, an app-generated plan: not the user's own message.
  await w.handlers["opencode:prompt"]({ sessionId: "lead", text: "Job finished: here is the result", messageID: "result", appGenerated: true });
  await w.deliver("result", "lead");
  await w.service.reconnect(); await w.service.idle();
  assert.equal(w.store.sessions({ enabledOnly: false }).length, 0);
  assert.equal(w.modelCalls, 0);
  for (const sid of ["job", "internal"]) assert.equal((await w.handlers["requests:conversation"]({ sessionId: sid })).tracking.state, "current", "an excluded session is not a tracking failure");

  // The conversation is still ordinary: its next typed message is tracked, and the earlier job text is not an ask.
  await w.ask("lead", "Please add dark mode", "real");
  const read = await w.handlers["requests:conversation"]({ sessionId: "lead" });
  assert.deepEqual(read.requests.map((r) => r.source.span.quote), ["Please add dark mode"]);
  // A message that reaches an already tracked chat without human origin (a job result) is not an ask either.
  const calls = w.modelCalls;
  await w.oc.sendPrompt({ sessionId: "lead", text: "Job finished: a second result", messageID: "result-2", origin: "unknown" });
  await w.deliver("result-2", "lead");
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "lead" })).requests.length, 1);
  assert.equal(w.modelCalls, calls);
});

test("restart and reconnect keep one enrollment and one request per ask; a later ask joins the same enrollment", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { s: alpha } });
  await w.ask("s", "Make the mockup", "h1");
  const enrollment = w.store.enrollment("s").id;
  const before = await w.handlers["requests:conversation"]({ sessionId: "s" });
  const calls = w.modelCalls;

  await w.reopen(); await w.service.reconnect(); await w.service.idle();
  const after = await w.handlers["requests:conversation"]({ sessionId: "s" });
  assert.deepEqual(after.requests, before.requests);
  assert.equal(w.modelCalls, calls, "a restart replays accepted attribution, it does not ask the model again");
  assert.equal(w.store.sessions({ enabledOnly: false }).length, 1);

  await w.ask("s", "Also a CSV please", "h2");
  assert.equal(w.store.enrollment("s").id, enrollment);
  assert.equal(w.store.sessions({ enabledOnly: false }).length, 1);
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "s" })).requests.length, 2);
  assert.deepEqual(w.errors, []);
});

test("a conversation whose project cannot be resolved still sends; tracking says so and starts once it can", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { s: alpha } });
  w.identifyFails = true;
  const sent = await w.handlers["opencode:prompt"]({ sessionId: "s", text: "Make the mockup", messageID: "h1" });
  assert.ok(sent, "the message was still sent");
  assert.equal(w.store.enrollment("s"), null, "no guessed project, no enrollment");
  const read = await w.handlers["requests:conversation"]({ sessionId: "s" });
  assert.equal(read.tracking.state, "error");
  assert.equal(read.requests.length, 0);

  w.identifyFails = false;
  const retried = await w.handlers["requests:retry"]({ sessionId: "s", mutationId: "again" });
  assert.equal(retried.ok, true);
  assert.equal(w.store.enrollment("s").project_slug, (await w.registry.lookup(alpha)).slug);
  await w.service.idle();
  assert.notEqual((await w.handlers["requests:conversation"]({ sessionId: "s" })).tracking.state, "error");
});

test("a conversation left off by the removed control is turned back on at its next ask with a fresh boundary", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { s: alpha } });
  const slug = (await w.registry.identify(alpha)).slug;
  w.store.enroll({ sessionId: "s", projectSlug: slug, enabled: true });
  w.time += 10; w.store.enroll({ sessionId: "s", projectSlug: slug, enabled: false });
  assert.equal(w.store.enrollment("s").enabled, 0);
  w.time += 10;
  await w.ask("s", "Back to work: add a footer", "h1");
  assert.equal(w.store.enrollment("s").enabled, 1);
  assert.equal(w.store.enrollment("s").since_at, 1020, "the boundary is the moment tracking resumed, not the old one");
  assert.deepEqual((await w.handlers["requests:conversation"]({ sessionId: "s" })).requests.map((r) => r.source.span.quote), ["Back to work: add a footer"]);
});

test("the production engine is wired with the box-side scope resolver (agents conversation kind, session folder, project registry)", () => {
  const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  const wiring = index.slice(index.indexOf("requestsEngine = createRequestsEngine({"), index.indexOf("oc.setRequestObserver(requestsEngine)"));
  assert.match(wiring, /resolveScope: createScopeResolver\(\{/);
  assert.match(wiring, /conversationKind: \(sid\) => agentsEngine\.conversationKind\(sid\)/);
  assert.match(wiring, /readSession: \(sid\) => oc\.readSession\(sid\)/);
  assert.match(wiring, /knowledgeEngine\.registry\?\.identify\(directory\)/);
});

test("a slow scope lookup never holds the send; tracking starts when it resolves, from that message", async (t) => {
  const { alpha } = await projects();
  let open; const scopeGate = new Promise((resolve) => { open = resolve; });
  const w = await world(t, { directories: { s: alpha }, scopeGate, trackWaitMs: 10 });
  const sent = await w.handlers["opencode:prompt"]({ sessionId: "s", text: "Make the mockup", messageID: "h1" });
  assert.ok(sent, "the message was sent while the scope lookup was still pending");
  assert.equal(w.store.enrollment("s"), null, "the scope hadn't resolved yet");
  open(); await new Promise((r) => setTimeout(r, 100)); await w.service.idle();
  assert.equal(w.store.enrollment("s")?.enabled, 1);
  await w.deliver("h1", "s");
  assert.deepEqual((await w.handlers["requests:conversation"]({ sessionId: "s" })).requests.map((r) => r.source.span.quote), ["Make the mockup"], "the first message is not lost to the slow lookup");
  assert.deepEqual(w.errors, []);
});

// The lead proposes work and the human only says "ok": the approval is the ask. A scripted writer stands in for the attribution
// model and follows the contract (approval of a proposal in packet.precedingAssistant → new, titled from the proposal).
const proposal = "The cause is the missing retry. I'll send this rule change to the Architect: retry the writer once on a fenced reply.";
const approving = (seen) => (p) => {
  seen.push(p);
  const approved = p.precedingAssistant && /^(ok|go ahead)$/i.test(p.source.text);
  const intent = approved ? { kind: "new", title: "Send the retry rule change to the Architect" } : { kind: "follow_up", title: null };
  return { v: 1, intents: [{ ...intent, span: { start: 0, end: p.source.text.length, quote: p.source.text }, requestId: null, reason: "synthetic", resolvesIntakeId: null, notify: null }] };
};

test("a lead proposal followed by 'ok' becomes one request, titled from the proposal, that a handoff can bind to", async (t) => {
  const { alpha } = await projects();
  const seen = [], w = await world(t, { directories: { s: alpha }, script: approving(seen) });
  await w.ask("s", "Why didn't the writer retry?", "h1");
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "s" })).requests.length, 0, "a question is not an ask");
  await w.reply("a1", "s", proposal);
  await w.ask("s", "ok", "h2");

  const read = await w.handlers["requests:conversation"]({ sessionId: "s" });
  assert.deepEqual(read.requests.map((r) => [r.title, r.source.span.quote]), [["Send the retry rule change to the Architect", "ok"]]);
  assert.equal(seen.at(-1).precedingAssistant.text, proposal);
  assert.equal(seen.at(-1).precedingAssistant.messageId, "a1");
  assert.equal(seen[0].precedingAssistant, undefined, "nothing precedes the first message");
  // The approving message is a resolved source a dispatch can select (what the lead reads through request_context).
  const context = w.store.context({ sessionId: "s" });
  const delivered = context.delivered.find((d) => d.userMessageId === "h2");
  assert.equal(delivered.classification, "resolved");
  assert.equal(delivered.spans.length, 1);
  assert.equal(delivered.spans[0].request.requestId, read.requests[0].request.requestId);
  assert.deepEqual(w.errors, []);
});

test("'ok', 'thanks' and 'why?' with nothing actionable to approve create no request", async (t) => {
  const { alpha } = await projects();
  const seen = [], w = await world(t, { directories: { s: alpha }, script: approving(seen) });
  await w.ask("s", "ok", "h1");
  await w.reply("a1", "s", proposal);
  await w.ask("s", "Thanks!", "h2");
  await w.ask("s", "Why?", "h3");
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "s" })).requests.length, 0);
  assert.equal(seen[0].precedingAssistant, undefined, "a plain 'ok' with no lead reply before it carries no excerpt");
  assert.equal(seen[1].precedingAssistant.text, proposal);
  assert.equal(seen[2].precedingAssistant, undefined, "only the reply right before a human message counts, not one an earlier human message already answered");
});

test("the excerpt is the lead's own reply text only, bounded to its last 2 KiB, and never crosses a session", async (t) => {
  const { alpha } = await projects();
  const seen = [], w = await world(t, { directories: { s: alpha, other: alpha }, script: approving(seen) });
  await w.ask("s", "Look into the retry", "h1");
  await w.reply("a0", "other", "A different conversation's reply");
  const long = `${"filler ".repeat(600)}Proposal: send the retry rule to the Architect.`;
  await w.reply("a1", "s", long);
  await w.ask("s", "ok", "h2");
  const excerpt = seen.at(-1).precedingAssistant;
  assert.equal(excerpt.text.length, 2048);
  assert.ok(long.endsWith(excerpt.text), "the tail of the reply is kept: that is where the proposal is");
  assert.ok(!JSON.stringify(seen.at(-1)).includes("TOOL-OUTPUT-SECRET"), "no tool output reaches the attribution model");
  assert.ok(!JSON.stringify(seen.at(-1)).includes("different conversation"));
});

test("a reply from before the tracking boundary is never the excerpt for the first ask after tracking is re-enabled", async (t) => {
  const { alpha } = await projects();
  const seen = [], w = await world(t, { directories: { s: alpha }, script: approving(seen) });
  const slug = (await w.registry.identify(alpha)).slug;
  await w.ask("s", "Why didn't the writer retry?", "h1");
  await w.reply("a1", "s", proposal);
  w.time += 10; w.store.enroll({ sessionId: "s", projectSlug: slug, enabled: false });
  w.time += 10;
  await w.ask("s", "ok", "h2");
  assert.equal(w.store.enrollment("s").enabled, 1);
  assert.ok(w.store.enrollment("s").since_at > 1000, "the boundary moved past the old reply");
  assert.equal(seen.at(-1).source.text, "ok");
  assert.equal(seen.at(-1).precedingAssistant, undefined, "the pre-boundary reply isn't carried");
  assert.equal((await w.handlers["requests:conversation"]({ sessionId: "s" })).requests.length, 0, "so the first 'ok' approves nothing");
});

test("the excerpt is capped at 2,048 UTF-8 bytes, keeps the tail and never splits a character", () => {
  for (const unit of ["界", "🙂", "é", "a"]) {
    const text = `start-${unit.repeat(3000)}-end`;
    const out = excerpt(text);
    assert.ok(Buffer.byteLength(out) <= 2048, `${unit}: ${Buffer.byteLength(out)} bytes`);
    assert.ok(Buffer.byteLength(out) > 2048 - 4, `${unit}: keeps as much of the tail as fits`);
    assert.ok(text.endsWith(out), `${unit}: a true tail`);
    assert.ok(!out.includes("\uFFFD") && Buffer.from(out, "utf8").toString("utf8") === out, `${unit}: valid text`);
  }
  assert.equal(excerpt("short reply"), "short reply");
});

// Root cause of the stuck Fleet tracking: one message whose attribution kept failing used up its three tries within a minute,
// after which every reconcile pass threw before recording any later message as delivered, so nothing after it was tracked.
test("a failing message never delays later ones: they are delivered and classified at once, before its next retry", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { s: alpha }, script: (p) => { if (p.source.text === "boom") throw new Error("provider unavailable"); return intent(p.source.text); } });
  await w.ask("s", "boom", "h1");
  const key = w.store.extractionForSource({ sessionId: "s", kind: "intent", sourceId: "h1" });
  const retryAt = w.store.extraction(key).next_at;
  await w.ask("s", "Make the page", "h2");
  assert.ok(w.time < retryAt, "still before the failed message's next retry");
  assert.equal(w.store.intake("h2").state, "delivered");
  assert.deepEqual(w.store.readList({ sessionId: "s" }).requests.map((r) => r.objective), ["Make the page"], "the later ask is classified immediately");
  assert.deepEqual(w.store.unclassified("s").map((s) => s.message_id), ["h1"]);
});

test("a failing message is retried after 5s, 30s, 2m and 5m, then given up with the cause logged", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { s: alpha }, script: (p) => { if (p.source.text === "boom") throw new Error("provider unavailable"); return intent(p.source.text); } });
  await w.ask("s", "boom", "h1");
  const row = () => w.store.extraction(w.store.extractionForSource({ sessionId: "s", kind: "intent", sourceId: "h1" }));
  const delays = [row().next_at - w.time];
  for (let i = 0; i < 6 && w.store.unclassified("s").length; i++) {
    w.time = row().next_at - 1; await w.service.reconnect(); await w.service.idle();
    assert.equal(row().attempts, delays.length, "no retry before its time");
    w.time = row().next_at; await w.service.reconnect(); await w.service.idle();
    if (!row().done) delays.push(row().next_at - w.time);
  }
  assert.deepEqual(delays.slice(0, 4), [5_000, 30_000, 120_000, 300_000]);
  assert.equal(w.store.unclassified("s").length, 0, "given up after bounded retries, never forever");
  assert.equal(row().attempts, 5);
  assert.ok(w.errors.some((e) => /gave up attributing intent/.test(String(e[0]))), "giving up is logged");
  assert.ok(w.errors.some((e) => /attribution failed/.test(String(e[0])) && /provider unavailable/.test(e.join(" "))), "each failure is logged with its cause");
});

test("the per-message attribution receives the known projects and stores the labels it returns", async (t) => {
  const { alpha } = await projects();
  const seen = [];
  const w = await world(t, { directories: { s: alpha },
    listProjects: async () => [{ slug: "ronda-0a1b2c3d4e", name: "Ronda", brief: "Customer research chat" }, { slug: "x".repeat(70), name: "too long" }],
    script: (p) => { seen.push(p); const out = intent(p.source.text); out.intents[0].project = p.source.text.includes("Ronda") ? "ronda-0a1b2c3d4e" : "unknown-9999999999"; return out; } });
  await w.ask("s", "Check the Ronda funnel", "h1");
  await w.ask("s", "Clean up old Docker images", "h2");
  assert.deepEqual(seen[0].projects, [{ slug: "ronda-0a1b2c3d4e", name: "Ronda", brief: "Customer research chat" }]);
  const [ronda, docker] = ["Check the Ronda funnel", "Clean up old Docker images"].map((q) => w.store.readList({ sessionId: "s" }).requests.find((r) => r.objective === q).request);
  assert.deepEqual(w.store.requestProjects(ronda), [ronda.projectSlug, "ronda-0a1b2c3d4e"], "the known slug labels the request");
  assert.deepEqual(w.store.requestProjects(docker), [docker.projectSlug], "an unknown slug is dropped: the request stays under the conversation's project");
});

test("an unreadable project list never blocks attribution", async (t) => {
  const { alpha } = await projects();
  const w = await world(t, { directories: { s: alpha }, listProjects: async () => { throw new Error("registry down"); } });
  await w.ask("s", "Make the page", "h1");
  assert.equal(w.store.readList({ sessionId: "s" }).requests.length, 1);
});
