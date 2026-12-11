#!/usr/bin/env node
// Probe for Manta's topic tools (consolidated work, phase 3c) on the REAL pinned OpenCode V2 binary, no API spend.
//
//   node scripts/opencode-v2/topic-tools.e2e.mjs
//
// The real `manta` plugin runs inside a sandboxed opencode with a scripted stand-in for the model. The plugin talks to a small HTTP box whose
// topic routes are the REAL ones (src/server/topics/leadRoutes.mjs) bound by the REAL agents engine (`bindTopicCall`, reading the sandbox's
// transcript through src/server/opencode.mjs), with an in-memory stand-in for the topics engine of phase 3a (the signatures of contract §7).
//
// Asserts: a scripted reply calls each tool and the engine receives the verified call's own session, message and reply; promotion moves exactly
// the N most recent earlier human plain-chat messages (a background message and a message in a topic are skipped); the engine's refusal reaches
// the model verbatim; the same tools called from a chat that is not a project's are refused and touch nothing; a forged session / message / call
// id is refused; the topic rules reach a project chat's system prompt and not a plain chat's; the topic line is NOT in the system prompt but in a box
// note on the message being answered (a plain chat has none), and what the model is sent is byte-identical across the requests of one reply up to and
// including that message; the SYSTEM PROMPT is identical across two replies and no message already sent is ever changed: the notes of earlier replies stay on their
// messages, and the prompt-cache simulation (cache-sim.mjs) over all the chat's requests finds each one reading back to the end of the one before
// (prompt cache, owner review of 3c, findings 1 and round 2).
//
// Then the REAL topics engine (src/server/topics/liveKit.mjs over a scratch store, the production `oc.postSynthetic`) takes the stand-in's place and the real
// `topic_done` plugin tool is called inside a running turn (consolidated work, 3a's outcome card): the tool's call goes plugin → route → bound call → `lead.done`
// with the VERIFIED call's session as the in-turn caller, and the card is posted from inside the call. Asserts: exactly one card, in the transcript before the
// turn ends and before Manta's closing text, and the turn made exactly its two model calls (the tool step and the closing text): the card added none.
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) and manta-server (:8787) are never contacted.

import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { TOPICS_ONLY } from "../../src/server/topics/leadRoutes.mjs";
import { createLeadHarness } from "../topics/lead-harness.mjs";
import { simulate } from "./cache-sim.mjs";
import { makeLive, HOUR } from "../../src/server/topics/liveKit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const PLUGIN_DIR = join(ROOT, "docs", "opencode-plugins-v2", "manta");
const TOKEN = "ab34".repeat(8);

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 700)}` : ""}`);
};
const j = (v) => JSON.stringify(v);
const NOTE_MARK = "[Box note.";
/** The newest user message with text of a model request (the message the reply answers), and its index. */
const answered = (body) => {
  const msgs = body.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "user" && textOfMsg(msgs[i]).length > 0) return { i, text: textOfMsg(msgs[i]) };
  return { i: -1, text: "" };
};

// ---- the scripted model: what it does is a function of the last user text and how many tool results followed it ----
const textOf = (m, { founderOnly = false } = {}) => {
  const parts = typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text);
  return parts.filter((t) => !(founderOnly && t.startsWith(NOTE_MARK))).join("\n");
};
const textOfMsg = (m) => (typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text)).join("\n");
const isResult = (m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result");
const PLANS = {
  "E2E start-promotion": { tool: /topic_start$/, input: { title: "Switch iOS maps to Mapbox?", earlierMessages: 2 } },
  "E2E suggest": { tool: /topic_suggest$/, input: { topicId: "t_menu" } },
  "E2E title": { tool: /topic_title$/, input: { topicId: "t_menu", title: "Read menus into the app" } },
  "E2E done-refused": { tool: /topic_done$/, input: { topicId: "t_menu", conclusion: "Menus are read.", kind: "done" } },
  "E2E real done": { tool: /topic_done$/, input: { topicId: "t_real", conclusion: "Menus are read.", kind: "done" } },
  "E2E done": { tool: /topic_done$/, input: { topicId: "t_menu", conclusion: "Menus are read.", kind: "done" } },
};
const decideFn = (body) => {
  const msgs = body.messages ?? [];
  let last = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "user" && !isResult(msgs[i])) { last = i; break; }
  const text = last >= 0 ? textOf(msgs[last], { founderOnly: true }) : ""; // the box note (a part of its own, first) is not the founder's words
  const plan = Object.entries(PLANS).find(([k]) => text.startsWith(k))?.[1];
  const answered = msgs.slice(last + 1).filter(isResult).length;
  const name = plan ? (body.tools ?? []).map((t) => t.name).find((n) => plan.tool.test(n)) : null;
  if (plan && name && answered === 0) return { kind: "tool", name, input: plan.input };
  return { kind: "text", text: "Noted." };
};

const oc = await import("../../src/server/opencode.mjs");
const harness = await createLeadHarness({ oc, token: TOKEN });
const { world, topics } = harness;
const boxUrl = harness.url;
const mock = await startMockAnthropic({ decideFn });
let sb;
try {
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    plugins: [PLUGIN_DIR],
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
    env: { ANTHROPIC_API_KEY: "mock", MANTA_SERVER_URL: boxUrl, MANTA_BOX_TOKEN: TOKEN },
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  oc._setApiBase(sb.url);

  const api = async (method, path, body) => {
    const res = await fetch(sb.url + path, { method, headers: { authorization: sb.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const newSession = async () => (await api("POST", "/api/session", { location: { directory: sb.projectDir }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id;
  const say = async (sid, text, { human = true } = {}) => {
    if (!human) world.background.add(text);
    await api("POST", `/api/session/${sid}/prompt`, { text });
    await Promise.race([api("POST", `/api/experimental/session/${sid}/wait`), new Promise((_, rej) => setTimeout(() => rej(new Error(`turn timed out: ${text}`)), 60_000))]);
    const messages = await oc.listMessages(sid, { limit: 200 });
    harness.noteMessages(messages);
    return messages;
  };
  const idOf = harness.idOf;

  world.chat = await newSession();
  world.plain = await newSession();
  world.projectChats.add(world.chat);

  // an exchange: three human messages, with a background message between the second and the third
  await say(world.chat, "chat one");
  await say(world.chat, "chat two");
  await say(world.chat, "scheduled check-in", { human: false });
  await say(world.chat, "chat three");
  const before = mock.requests.length;
  const afterStart = await say(world.chat, "E2E start-promotion");

  const turn = idOf(afterStart, "E2E start-promotion");
  const start = topics.starts[0];
  check("topic_start reached the topics engine once", topics.starts.length === 1, j(topics.starts));
  check("the engine got the call's own session and the message being answered (not anything the model sent)", start?.sessionId === world.chat && start?.messageId === turn, j({ start, turn }));
  check("promotion moved exactly the two most recent earlier HUMAN plain-chat messages, oldest first (the background one skipped)", j(start?.messageIds) === j([idOf(afterStart, "chat two"), idOf(afterStart, "chat three")]), j(start?.messageIds));
  check("the title is the model's", start?.title === "Switch iOS maps to Mapbox?", j(start));
  const resultReachedModel = (needle) => mock.requests.slice(before).some((r) => JSON.stringify(r.body.messages).includes(needle));
  check("the result reached the model: topic id and the promotion sentence", resultReachedModel("Topic started (id t_new)") && resultReachedModel("2 earlier messages moved into it"), "");

  // the same reply's two requests carry byte-identical system text, and the rules + topic line are in it
  const sysOf = (r) => JSON.stringify(r.body.system);
  const replyReqs = mock.requests.slice(before);
  const ans0 = answered(replyReqs[0].body);
  check("the reply made two model requests (the tool call, then the closing text)", replyReqs.length === 2, String(replyReqs.length));
  check("the system text is byte-identical across the requests of one reply", replyReqs.length === 2 && sysOf(replyReqs[0]) === sysOf(replyReqs[1]), "");
  check("a project chat's system prompt carries the topic rules", sysOf(replyReqs[0]).includes("## Topics in this chat") && sysOf(replyReqs[0]).includes("topic_start"), sysOf(replyReqs[0]).slice(0, 300));
  check("the topic line is NOT in the system prompt", !sysOf(replyReqs[0]).includes("This message has no topic yet.") && !sysOf(replyReqs[0]).includes(NOTE_MARK), "");
  check("…it is a box note on the message being answered (no topic yet, the active topics), marked as not the founder's words", ans0.text.startsWith(NOTE_MARK) && ans0.text.includes("not the founder's words") && ans0.text.includes("This message has no topic yet.") && ans0.text.includes("t_menu") && ans0.text.includes("E2E start-promotion"), ans0.text.slice(0, 500));
  check("…lists the founder's two latest earlier messages that are in no topic (not the background one)", ans0.text.includes("- chat two") && ans0.text.includes("- chat three") && !ans0.text.includes("scheduled check-in") && !ans0.text.includes("- chat one"), ans0.text.slice(-600));
  const ans1 = answered(replyReqs[1].body);
  // (the provider moves its own cache breakpoint, `cache_control`, to the newest message at each request: that marker is not ours and is left out)
  const noMarker = (v) => j(v).replace(/,"cache_control":\{[^}]*\}/g, "");
  const noteCount = (r) => j(r.body.messages).split(NOTE_MARK).length - 1;
  check("the two requests of the reply carry byte-identical messages up to and including the answered one, and the same notes", replyReqs.length === 2 && ans1.i === ans0.i && noMarker(replyReqs[0].body.messages.slice(0, ans0.i + 1)) === noMarker(replyReqs[1].body.messages.slice(0, ans0.i + 1)) && noteCount(replyReqs[0]) === noteCount(replyReqs[1]) && noteCount(replyReqs[0]) >= 1, j({ i0: ans0.i, i1: ans1.i, n0: noteCount(replyReqs[0]), n1: noteCount(replyReqs[1]) }));

  // suggest, title, done (refused, then allowed)
  const suggestBefore = mock.requests.length;
  const aSuggest = await say(world.chat, "E2E suggest");
  const second = mock.requests[suggestBefore];
  check("the next reply's system prompt is byte-identical to the previous reply's, although its topic line changed", sysOf(second) === sysOf(replyReqs[0]), "");
  // history is append-only: the notes of earlier replies stay on their messages, unchanged
  const lastOfReply = replyReqs[replyReqs.length - 1].body.messages;
  check("…and the previous reply's messages are sent unchanged (notes included), only new messages follow", noMarker(second.body.messages.slice(0, lastOfReply.length)) === noMarker(lastOfReply), j(second.body.messages.slice(-3)).slice(0, 500));
  check("…and this reply's message carries its own note", answered(second.body).text.startsWith(NOTE_MARK), answered(second.body).text.slice(0, 200));
  const suggest = topics.suggests[0];
  const holder = aSuggest.find((m) => m.info.role === "assistant" && (m.parts ?? []).some((p) => p.type === "tool" && /topic_suggest$/.test(p.tool)));
  check("topic_suggest recorded under THIS reply (the assistant message holding the call)", suggest?.sessionId === world.chat && suggest?.topicId === "t_menu" && suggest?.assistantMessageId === holder?.info.id, j({ suggest, holder: holder?.info.id }));
  await say(world.chat, "E2E title");
  check("topic_title reached the engine", topics.titles[0]?.topicId === "t_menu" && topics.titles[0]?.title === "Read menus into the app", j(topics.titles));
  const beforeDone = mock.requests.length;
  await say(world.chat, "E2E done-refused");
  check("topic_done: the engine's refusal reached the model verbatim", mock.requests.slice(beforeDone).some((r) => JSON.stringify(r.body.messages).includes("Not closed: Dev's task is still running")), "");
  topics.workRunning = false;
  const beforeOk = mock.requests.length;
  await say(world.chat, "E2E done");
  check("topic_done succeeded once the engine allowed it", topics.dones.length === 2 && topics.dones[1].kind === "done" && topics.dones[1].conclusion === "Menus are read.", j(topics.dones));
  check("…and the model was told", mock.requests.slice(beforeOk).some((r) => JSON.stringify(r.body.messages).includes("Closed: the outcome card is in the chat.")), "");

  // a chat that is not a project's
  const startsBefore = topics.starts.length;
  const reqsBefore = mock.requests.length;
  await say(world.plain, "E2E start-promotion");
  check("from a chat that is not a project's the tool is refused with the one sentence, and the engine is untouched", topics.starts.length === startsBefore && mock.requests.slice(reqsBefore).some((r) => JSON.stringify(r.body.messages).includes(`No topic started: ${TOPICS_ONLY}`)), "");
  const plainReq = mock.requests[reqsBefore];
  check("a plain chat gets neither the topic rules nor a box note", !sysOf(plainReq).includes("## Topics in this chat") && !j(plainReq.body.messages).includes(NOTE_MARK), "");

  // the provider's prompt cache over everything the project chat sent (the rule is scripts/opencode-v2/cache-sim.mjs): each request must read
  // back to the end of the request before it, i.e. nothing already sent was changed
  const chatReqs = mock.requests.filter((r) => sysOf(r).includes("## Topics in this chat"));
  const rows = simulate(chatReqs.map((r) => r.body));
  console.log("       request  total   read  written(bytes)  [wrote up to]");
  rows.forEach((r, i) => console.log(`       ${String(i + 1).padStart(7)} ${String(r.total).padStart(6)} ${String(r.read).padStart(6)} ${String(r.written).padStart(8)}  [${r.wroteTo}]`));
  console.log(`       written in total: ${rows.reduce((n, r) => n + r.written, 0)}`);
  check("the project chat's requests carry one message breakpoint each (the simulation has something to measure)", rows.length >= 8 && rows.every((r) => r.msgBps === 1), j(rows));
  const misses = rows.map((r, i) => (i > 0 && r.read < rows[i - 1].wroteTo ? i + 1 : 0)).filter(Boolean);
  check("every request of the project chat (each new reply's first one included) reads the cache up to the previous request's tail", misses.length === 0, `requests that missed: ${misses.join(", ")}`);

  // forged ids, posted straight at the box
  const post = async (op, body) => (await fetch(`${boxUrl}/api/topics/lead/${op}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  const real = (await oc.listMessages(world.chat, { limit: 200 })).filter((m) => m.info.role === "assistant").at(-2);
  const realCall = real.parts.find((p) => p.type === "tool");
  const forged = [
    ["a session that does not exist", { sessionID: "ses_nope", messageID: real.info.id, callID: realCall.callID, topicId: "t_menu", conclusion: "x", kind: "done" }],
    ["a message id that holds no such call", { sessionID: world.chat, messageID: "msg_forged", callID: realCall.callID, topicId: "t_menu", conclusion: "x", kind: "done" }],
    ["a call id the message does not hold", { sessionID: world.chat, messageID: real.info.id, callID: "call_forged", topicId: "t_menu", conclusion: "x", kind: "done" }],
    ["the real call, already finished (not running any more)", { sessionID: world.chat, messageID: real.info.id, callID: realCall.callID, topicId: "t_menu", conclusion: "x", kind: "done" }],
  ];
  const donesBefore = topics.dones.length;
  for (const [name, body] of forged) {
    const r = await post("done", body);
    check(`forged: ${name} is refused`, r.ok === false && typeof r.error === "string", j(r));
  }
  check("…and none reached the engine", topics.dones.length === donesBefore, j(topics.dones));
  // ---- the real topic_done, inside a running turn, against the REAL topics engine ----
  const realChat = await newSession();
  world.projectChats.add(realChat);
  await say(realChat, "Reply with exactly: hello");
  const live = makeLive({ thread: false, projects: { [realChat]: "envie" }, history: (a) => (a.op === "texts" ? { texts: Object.fromEntries((a.ids ?? []).map((id) => [id, "Read the menus"])) } : {}) });
  live.live.createThread({ project: "envie", key: realChat, liveSessionId: realChat, createdBy: "migration" });
  live.live.createTopic({ id: "t_real", project: "envie", threadKey: realChat, title: "Read menus", createdBy: "manta", at: live.clock.now - 5 * HOUR });
  live.live.setRow({ sessionId: realChat, messageId: "msg_first", topicId: "t_real", reason: "manta", at: live.clock.now - 5 * HOUR });
  const posted = []; // every card post the engine made, with the production poster doing the real thing
  live.deps.postSynthetic = (s2, body) => (posted.push({ sid: s2, body }), oc.postSynthetic(s2, body));
  live.deps.log = (...a) => console.log("[topics]", ...a);
  live.restart();
  live.state.running.add(realChat); // the chat's turn is running while the tool is called
  harness.useEngine(live.engine);
  try {
    const reqBefore = mock.requests.length;
    const withCard = () => mock.requests.filter((r) => JSON.stringify(r.body.messages).includes("Topic done")).length;
    const cardsBefore = withCard();
    const done0 = harness.requests.filter((r) => r.tool === "topic_done").length;
    await say(realChat, "E2E real done");
    const callsOfTurn = mock.requests.length - reqBefore;
    const card = live.live.post("t_real", "outcome");
    const doneRequests = harness.requests.filter((r) => r.tool === "topic_done").slice(done0);
    check("real topic_done: the plugin tool reached the box once", doneRequests.length === 1, j(doneRequests.map((r) => r.input?.topicId)));
    check("real topic_done: the topic is closed and the card was posted (state posted, one post)", live.live.topic("t_real").doneAt !== null && card?.state === "posted" && posted.length === 1, j({ card, posts: posted.length }));
    check("real topic_done: the card went to the verified call's own session, as a steered post that starts no model turn", posted[0]?.sid === realChat && posted[0]?.body.delivery === "steer" && posted[0]?.body.resume === false, j(posted[0] && { sid: posted[0].sid, delivery: posted[0].body.delivery, resume: posted[0].body.resume }));
    const recs = (await api("GET", `/api/session/${realChat}/message`)).data.slice().reverse().filter((m) => m.type !== "idle");
    const turnStart = recs.map((m) => m.type).lastIndexOf("user");
    const inTurn = recs.slice(turnStart);
    const cardAt = inTurn.findIndex((m) => m.id === card?.message_id);
    const lastAssistant = inTurn.map((m) => m.type).lastIndexOf("assistant");
    check("real topic_done: exactly one outcome card in the chat", recs.filter((m) => m.id === card?.message_id).length === 1 && recs.filter((m) => JSON.stringify(m).includes("Topic done: Read menus")).length === 1, recs.map((m) => m.type).join());
    check("real topic_done: the card is in the transcript BEFORE Manta's closing text, which is the last message of the turn", cardAt >= 0 && cardAt < lastAssistant && lastAssistant === inTurn.length - 1 && JSON.stringify(inTurn[lastAssistant]).includes("Noted."), inTurn.map((m) => m.type).join());
    check("real topic_done: the turn made exactly two model calls (the tool step, the closing text): the card added none", callsOfTurn === 2, `${callsOfTurn} request(s)`);
    check("real topic_done: the model saw the card inside that turn's own second call", withCard() - cardsBefore === 1, String(withCard() - cardsBefore));
    await live.engine.pumpPosts();
    check("real topic_done: a later pump posts nothing more (exactly once)", posted.length === 1, String(posted.length));
  } finally {
    harness.useEngine(null);
    live.close();
  }
} catch (e) {
  check("probe ran to completion", false, e?.stack ?? String(e));
} finally {
  await sb?.stop();
  await mock.close();
  await harness.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
