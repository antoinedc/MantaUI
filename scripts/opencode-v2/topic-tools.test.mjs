// Consolidated work, phase 3c — the plugin half of Manta's topic tools:
//   - tools/topics.ts: the four tools' request shape, the optional promotion argument, a refusal / a failed call relayed as text, never thrown;
//   - lib/lead.ts: the per-reply topic line — asked at the first request of a reply and put on the message being answered (never in the system
//     prompt: the system prompt is identical across replies, which keeps the chat's prompt cache), byte-identical for the rest of the reply, a
//     failed ask reuses the last text, an empty answer adds nothing, a chat with no brief is never asked.
// Pure — no network, no opencode binary (a fake box answers).

import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { IDENTITY, loadManta, restoreFetchAfterEach } from "./manta-plugin-kit.mjs";

const TOKEN = "7c6d".repeat(8);
const { tree, imp } = await loadManta(TOKEN);
after(() => tree.cleanup());
const { createLead, BOX_NOTE_START, BOX_NOTE_END } = await imp("lib/lead.mjs");
const { allTools } = await imp("tools/index.mjs");

restoreFetchAfterEach(afterEach);

function serveJson(status, body) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ method: init.method, path: new URL(String(url)).pathname, headers: { ...init.headers }, body: init.body ? JSON.parse(init.body) : undefined });
    if (status === "throw") throw new Error("ECONNREFUSED");
    return new Response(JSON.stringify(body), { status });
  };
  return calls;
}

const CTX = { sessionID: "ses_t1", messageID: "msg_a1", callID: "call_3", directory: "/work/proj" };
const tool = (name) => allTools.find((t) => t.name === name);

describe("the four topic tools", () => {
  test("registered, named as the contract names them, with a closed schema", () => {
    for (const name of ["topic_start", "topic_suggest", "topic_done", "topic_title"]) {
      const t = tool(name);
      assert.ok(t, name);
      assert.equal(t.input.additionalProperties, false, name);
    }
    assert.deepEqual(Object.keys(tool("topic_start").input.properties), ["title", "earlierMessages"]);
    assert.deepEqual(tool("topic_start").input.required, ["title"], "the promotion argument is optional and last");
    assert.equal(tool("topic_start").input.properties.earlierMessages.minimum, 1);
    assert.equal(tool("topic_start").input.properties.earlierMessages.maximum, 8);
    assert.deepEqual(Object.keys(tool("topic_done").input.properties), ["topicId", "conclusion", "kind"]);
    assert.deepEqual(tool("topic_done").input.properties.kind.enum, ["done", "stopped"]);
    assert.deepEqual(Object.keys(tool("topic_suggest").input.properties), ["topicId"]);
    assert.deepEqual(Object.keys(tool("topic_title").input.properties), ["topicId", "title"]);
  });

  test("the descriptions carry the rules and none of what the founder removed", () => {
    const all = ["topic_start", "topic_suggest", "topic_done", "topic_title"].map((n) => tool(n).description + JSON.stringify(tool(n).input)).join("\n");
    assert.match(tool("topic_start").description, /When in doubt, start one/);
    assert.match(tool("topic_start").description, /earlierMessages: 2/);
    assert.match(tool("topic_suggest").description, /Don't start a new topic/);
    assert.match(tool("topic_done").description, /Never ask the founder to confirm first/);
    assert.match(tool("topic_done").description, /600/);
    for (const banned of [/keep as chat/i, /make this a topic/i, /handled quietly/i, /personal thread/i]) assert.ok(!banned.test(all), String(banned));
  });

  test("topic_start posts the call identity and the title; earlierMessages only when given; says the id and the promotion", async () => {
    const calls = serveJson(200, { ok: true, topicId: "t_9", promotion: " 2 earlier messages moved into it." });
    const out = await tool("topic_start").execute({ title: "Fix cut-off addresses" }, CTX);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].path, "/api/topics/lead/start");
    assert.deepEqual(calls[0].body, { sessionID: "ses_t1", messageID: "msg_a1", callID: "call_3", title: "Fix cut-off addresses" });
    assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.match(out, /^Topic started \(id t_9\)\. 2 earlier messages moved into it\./);
    const promoted = serveJson(200, { ok: true, topicId: "t_9" });
    await tool("topic_start").execute({ title: "Switch iOS maps to Mapbox?", earlierMessages: 2 }, CTX);
    assert.equal(promoted[0].body.earlierMessages, 2);
  });

  test("suggest, done and title post to their own route with only their own arguments", async () => {
    let calls = serveJson(200, { ok: true });
    assert.match(await tool("topic_suggest").execute({ topicId: "t_1" }, CTX), /^Suggested/);
    assert.deepEqual([calls[0].path, calls[0].body], ["/api/topics/lead/suggest", { ...bodyIds(), topicId: "t_1" }]);
    calls = serveJson(200, { ok: true });
    assert.match(await tool("topic_done").execute({ topicId: "t_1", conclusion: "Shipped.", kind: "stopped" }, CTX), /^Closed/);
    assert.deepEqual([calls[0].path, calls[0].body], ["/api/topics/lead/done", { ...bodyIds(), topicId: "t_1", conclusion: "Shipped.", kind: "stopped" }]);
    calls = serveJson(200, { ok: true });
    assert.match(await tool("topic_title").execute({ topicId: "t_1", title: "Menu reader" }, CTX), /^Renamed/);
    assert.deepEqual([calls[0].path, calls[0].body], ["/api/topics/lead/title", { ...bodyIds(), topicId: "t_1", title: "Menu reader" }]);
  });

  test("a refusal comes back as the box's sentence, not as an error", async () => {
    serveJson(200, { ok: false, error: "Dev's task is still running" });
    assert.equal(await tool("topic_done").execute({ topicId: "t_1", conclusion: "x", kind: "done" }, CTX), "Not closed: Dev's task is still running");
    serveJson(200, { ok: false, error: 'This message is already in "Fix addresses"' });
    assert.equal(await tool("topic_start").execute({ title: "Again" }, CTX), 'No topic started: This message is already in "Fix addresses"');
    serveJson(200, { ok: false, error: "Topics exist only in a project's chat with Manta." });
    assert.equal(await tool("topic_suggest").execute({ topicId: "t_1" }, CTX), "Not suggested: Topics exist only in a project's chat with Manta.");
    serveJson(200, { ok: false });
    assert.match(await tool("topic_title").execute({ topicId: "t_1", title: "x" }, CTX), /^Not renamed: the box refused the call$/);
  });

  test("a failed call (box down, HTTP error) is also a sentence, never a throw", async () => {
    serveJson("throw", {});
    assert.match(await tool("topic_start").execute({ title: "x" }, CTX), /^No topic started: /);
    serveJson(500, { error: "boom" });
    assert.equal(await tool("topic_done").execute({ topicId: "t", conclusion: "c", kind: "done" }, CTX), "Not closed: boom");
  });
});

function bodyIds() {
  return { sessionID: "ses_t1", messageID: "msg_a1", callID: "call_3" };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// the topic line of a reply (lib/lead.ts)
// ---------------------------------------------------------------------------------------------------------------------------------

const LEAD = "You are Manta, the lead of this chat.";
const TOPIC = "This message is in the topic \"Read menus\" (id t_7): in progress.";
const TOPICS_PATH = "/api/topics/lead/turn-context";

function fakeBox(routes) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams) });
    const h = routes[`${init.method ?? "GET"} ${u.pathname}`];
    if (!h) return new Response("{}", { status: 404 });
    const out = await h();
    return new Response(JSON.stringify(out.body), { status: out.status ?? 200 });
  };
  return { calls, fetchFn };
}
function leadWith(routes, extra = {}) {
  const box = fakeBox(routes);
  return { box, lead: createLead({ fetch: box.fetchFn, base: () => "http://manta.test", headers: () => ({ authorization: `Bearer ${TOKEN}` }), topics: true, ...extra }) };
}
const userMsg = (text) => ({ role: "user", content: [{ type: "text", text }] });
const asstMsg = () => ({ role: "assistant", content: [{ type: "text", text: "ok" }] });
const ev = (sessionID, messages) => ({ sessionID, system: [{ ...IDENTITY }], messages: structuredClone(messages) });
const texts = (system) => system.map((b) => b.text);
const asks = (box) => box.calls.filter((c) => c.path === TOPICS_PATH);
/** The note on the message being answered (the newest user message with text): its first part, when it is a box note; null when there is none. */
const noteOf = (e) => {
  const first = e.messages.findLast((m) => m.role === "user" && m.content.some((p) => p.type === "text"))?.content?.[0]?.text;
  return typeof first === "string" && first.startsWith(BOX_NOTE_START) ? first : null;
};
const noteFor = (...blocks) => [BOX_NOTE_START, ...blocks, BOX_NOTE_END].join("\n\n");

describe("the topic line rides in the box note on the message being answered, decided once per reply", () => {
  test("the first request of a reply asks; every later request of the reply carries byte-identical messages; the next reply asks again; the system prompt is the same at both replies", async () => {
    let text = TOPIC;
    const { box, lead } = leadWith({ "GET /api/agents/lead-brief": () => ({ body: { text: LEAD } }), [`GET ${TOPICS_PATH}`]: () => ({ body: { text } }) });
    const first = [userMsg("fix the addresses")];
    const a = ev("ses_p", first);
    await lead.onContext(a);
    assert.deepEqual(texts(a.system), [IDENTITY.text, LEAD], "the topic line is not in the system prompt");
    assert.equal(noteOf(a), noteFor(TOPIC));
    assert.deepEqual(asks(box).map((c) => c.query), [{ sessionID: "ses_p" }]);
    // a tool step of the same reply, after the topic was started (the box's answer changed meanwhile): not asked, nothing changes
    text = "This message has no topic yet.";
    const stepMessages = [...first, { role: "assistant", content: [{ type: "tool-call", id: "t1" }] }, { role: "user", content: [{ type: "tool-result", id: "t1", output: "ok" }] }];
    const step = ev("ses_p", stepMessages);
    await lead.onContext(step);
    assert.equal(JSON.stringify(step.messages.slice(0, 1)), JSON.stringify(a.messages), "byte-identical messages up to and including the answered one");
    assert.equal(JSON.stringify(step.system), JSON.stringify(a.system));
    assert.equal(asks(box).length, 1);
    // the next reply asks afresh: its own note, the earlier user message without one, the same system prompt
    const second = ev("ses_p", [...first, asstMsg(), userMsg("and the quotes?")]);
    await lead.onContext(second);
    assert.equal(noteOf(second), noteFor("This message has no topic yet."));
    assert.deepEqual(second.messages[0], first[0], "nothing is left on the earlier message");
    assert.equal(JSON.stringify(second.system), JSON.stringify(a.system), "the system prompt of a project chat is identical across two replies");
    assert.equal(asks(box).length, 2);
  });

  test("an empty answer adds nothing; a chat with no brief (not a led chat) is never asked; a bare lead brief never asks", async () => {
    const empty = leadWith({ "GET /api/agents/lead-brief": () => ({ body: { text: LEAD } }), [`GET ${TOPICS_PATH}`]: () => ({ body: { text: "" } }) });
    const e1 = ev("ses_e", [userMsg("what map provider?")]);
    await empty.lead.onContext(e1);
    assert.deepEqual(texts(e1.system), [IDENTITY.text, LEAD]);
    assert.equal(noteOf(e1), null, "outside a project chat the box says nothing and nothing is added");
    assert.deepEqual(e1.messages, [userMsg("what map provider?")]);
    const unled = leadWith({ "GET /api/agents/lead-brief": () => ({ body: { text: "" } }), [`GET ${TOPICS_PATH}`]: () => ({ body: { text: TOPIC } }) });
    const e2 = ev("ses_n", [userMsg("hi")]);
    await unled.lead.onContext(e2);
    assert.deepEqual(texts(e2.system), [IDENTITY.text]);
    assert.equal(noteOf(e2), null);
    assert.equal(asks(unled.box).length, 0);
    const bare = leadWith({ "GET /api/agents/lead-brief": () => ({ body: { text: LEAD } }), [`GET ${TOPICS_PATH}`]: () => ({ body: { text: TOPIC } }) }, { topics: false });
    const e3 = ev("ses_b", [userMsg("hi")]);
    await bare.lead.onContext(e3);
    assert.equal(noteOf(e3), null);
    assert.equal(asks(bare.box).length, 0);
  });

  test("a failed ask reuses the chat's last text for the whole reply, else adds nothing, and is never retried inside the reply", async () => {
    let up = true;
    const { box, lead } = leadWith({ "GET /api/agents/lead-brief": () => ({ body: { text: LEAD } }), [`GET ${TOPICS_PATH}`]: () => (up ? { body: { text: TOPIC } } : { status: 503, body: {} }) });
    const first = [userMsg("one")];
    await lead.onContext(ev("ses_f", first));
    up = false;
    const secondRaw = [...first, asstMsg(), userMsg("two")];
    const second = ev("ses_f", secondRaw);
    await lead.onContext(second);
    assert.equal(noteOf(second), noteFor(TOPIC), "the last text, byte-identical");
    up = true;
    const step = ev("ses_f", [...secondRaw, { role: "assistant", content: [{ type: "tool-call", id: "t" }] }, { role: "user", content: [{ type: "tool-result", id: "t", output: "ok" }] }]);
    await lead.onContext(step);
    assert.equal(noteOf(step), noteOf(second), "not changed in the middle of the reply");
    assert.equal(asks(box).length, 2);
    // a chat that never had a text: nothing added
    const cold = leadWith({ "GET /api/agents/lead-brief": () => ({ body: { text: LEAD } }), [`GET ${TOPICS_PATH}`]: () => ({ status: 500, body: {} }) });
    const c = ev("ses_c", [userMsg("hi")]);
    await cold.lead.onContext(c);
    assert.equal(noteOf(c), null);
  });

  test("the topic line follows the running work inside the same note, and neither is in the system prompt", async () => {
    const WORK = "Work already going in this project.";
    const { lead } = leadWith(
      { "GET /api/agents/lead-brief": () => ({ body: { text: LEAD } }), "GET /api/agents/running-work": () => ({ body: { text: WORK } }), [`GET ${TOPICS_PATH}`]: () => ({ body: { text: TOPIC } }) },
      { work: true },
    );
    const e = ev("ses_o", [userMsg("hi")]);
    await lead.onContext(e);
    assert.deepEqual(texts(e.system), [IDENTITY.text, LEAD]);
    assert.equal(noteOf(e), noteFor(WORK, TOPIC));
  });
});
