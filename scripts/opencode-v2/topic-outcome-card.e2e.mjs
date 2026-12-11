#!/usr/bin/env node
// Probe for the topic outcome card (consolidated work, 3a) on the REAL pinned OpenCode V2 binary, no API spend.
//
//   node scripts/opencode-v2/topic-outcome-card.e2e.mjs
//
// Closing a topic posts a card into its conversation (src/server/topics/outcome.mjs). The card is a record, not a question: it must never start a model
// turn of its own. The REAL topics engine closes topics here (`lead.done` = Manta's topic_done tool call; `quietSweep` = the quiet close) and posts
// through the production `oc.postSynthetic`, against a sandboxed opencode with a scripted stand-in for the model that records every request it gets.
// A running turn that calls the tool is a `bash sleep` tool call: the tool is "running" while `lead.done` is called, exactly like topic_done.
//
// Asserts:
//   1. Done in an idle chat: no model request; the card is admitted exactly once (a retry with its id adds none); the person's next message is the run
//      that delivers it, with ONE reply;
//   2. a quiet close (the sweep, no running lead turn of its own) while a turn runs: the card is held, posted after the turn, no model request for it;
//   3. Done from a tool call inside the lead's running turn: the card is posted before the tool returns, is in the transcript BEFORE the turn ends and before
//      Manta's closing text (which stays the last message of the turn), and the turn made exactly the two model calls its tool step needs;
//   4. a quiet close in an idle chat makes no model request and waits for the next run.
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode (:4096) and manta-server (:8787) are never contacted.

import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";
import { CARD_POST_OPTIONS } from "../../src/server/topics/outcome.mjs";
import { makeLive, HOUR } from "../../src/server/topics/liveKit.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 700)}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mock = await startMockAnthropic({});
const oc = await import("../../src/server/opencode.mjs");
const world = [];
let sb;
try {
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    plugins: [],
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } } },
    env: { ANTHROPIC_API_KEY: "mock" },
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
  const wait = (sid) => Promise.race([api("POST", `/api/experimental/session/${sid}/wait`), sleep(60_000).then(() => { throw new Error("wait timed out"); })]);
  const send = (sid, text) => api("POST", `/api/session/${sid}/prompt`, { text });
  const records = async (sid) => (await api("GET", `/api/session/${sid}/message`)).data.slice().reverse(); // oldest first
  const inbox = async (sid) => (await api("GET", `/api/session/${sid}/inbox`)).data;
  const carrying = () => mock.requests.filter((r) => JSON.stringify(r.body.messages).includes("Topic done")).length;
  const countOf = (rs, type) => rs.filter((m) => m.type === type).length;
  const sorted = (sid, running) => {
    const w = makeLive({ thread: false, projects: { [sid]: "envie" }, history: (a) => (a.op === "texts" ? { texts: Object.fromEntries((a.ids ?? []).map((id) => [id, "Read the menus"])) } : {}) });
    w.live.createThread({ project: "envie", key: sid, liveSessionId: sid, createdBy: "migration" });
    w.live.createTopic({ id: "t_a", project: "envie", threadKey: sid, title: "Read menus", createdBy: "manta", at: w.clock.now - 5 * HOUR });
    w.live.setRow({ sessionId: sid, messageId: "msg_first", topicId: "t_a", reason: "manta", at: w.clock.now - 5 * HOUR });
    w.deps.postSynthetic = (s, body) => oc.postSynthetic(s, body); // the production poster
    w.deps.log = (...a) => console.log("[topics]", ...a);
    w.restart();
    world.push(w);
    if (running) w.state.running.add(sid);
    return w;
  };

  // ---- 1. an idle chat ----
  const idle = await newSession();
  await send(idle, "Reply with exactly: hello");
  await wait(idle);
  await sleep(1000);
  let w = sorted(idle, false);
  const before = mock.requests.length;
  const r = await w.engine.lead.done({ sessionId: idle, topicId: "t_a", conclusion: "Menus are read.", kind: "done" });
  await w.engine.pumpPosts();
  const cardId = w.live.post("t_a", "outcome").message_id;
  await oc.postSynthetic(idle, { id: cardId, text: "Topic done: Read menus", description: "Read menus", metadata: { source: "manta", manta: { kind: "topic-outcome", topicId: "t_a" } }, ...CARD_POST_OPTIONS }); // an uncertain-answer retry of the same post
  await sleep(3000);
  check("idle chat: topic closed", r.ok === true, JSON.stringify(r));
  check("idle chat: the box recorded the card as posted", w.live.post("t_a", "outcome").state === "posted", JSON.stringify(w.live.post("t_a", "outcome")));
  check("idle chat: closing the topic made no model request", mock.requests.length === before, `${mock.requests.length - before} request(s)`);
  const inboxed = (await inbox(idle)).filter((i) => i.id === cardId);
  check("idle chat: the card was admitted exactly once (the retry with its id added none)", inboxed.length === 1, JSON.stringify(inboxed).slice(0, 300));
  const replies1 = countOf(await records(idle), "assistant");
  await send(idle, "Reply with exactly: again");
  await wait(idle);
  await sleep(1500);
  const rs1 = await records(idle);
  const at = rs1.findIndex((m) => m.id === cardId);
  check("idle chat: the person's next message is the run that delivers the card: once, just before that message", rs1.filter((m) => m.id === cardId).length === 1 && at >= 0 && rs1[rs1.length - 1].type !== "synthetic" && rs1.slice(at).some((m) => m.type === "user"), rs1.map((m) => m.type).join());
  check("idle chat: that run made ONE reply (to the person), not one for the card as well", countOf(rs1, "assistant") === replies1 + 1, `${countOf(rs1, "assistant") - replies1} new repl(ies)`);
  check("idle chat: the model got the card only inside that run's request", carrying() === 1, String(carrying()));

  // ---- 2. a quiet close while a turn runs: held, then posted after the turn ----
  const quietWorld = (sid, running) => {
    const q = makeLive({ thread: false, projects: { [sid]: "envie" }, writer: async () => "Where it stood: the menus are read.", history: (a) => (a.op === "lastExchanges" ? { lines: ["Read the menus"] } : a.op === "texts" ? { texts: {} } : {}) });
    q.live.createThread({ project: "envie", key: sid, liveSessionId: sid, createdBy: "migration" });
    q.live.createTopic({ id: "t_q", project: "envie", threadKey: sid, title: "Old menus", createdBy: "manta", at: q.clock.now - 4 * 24 * HOUR });
    q.live.setRow({ sessionId: sid, messageId: "msg_old", topicId: "t_q", reason: "manta", at: q.clock.now - 4 * 24 * HOUR });
    q.live.createTopic({ id: "t_cur", project: "envie", threadKey: sid, title: "Current", createdBy: "manta", at: q.clock.now - HOUR }); // the turn that runs belongs to this one, so t_q is quiet
    q.live.setRow({ sessionId: sid, messageId: "msg_cur", topicId: "t_cur", reason: "manta", at: q.clock.now - HOUR });
    q.deps.postSynthetic = (s2, body) => oc.postSynthetic(s2, body);
    q.deps.log = (...a) => console.log("[topics]", ...a);
    q.restart();
    world.push(q);
    if (running) q.state.running.add(sid);
    return q;
  };
  const busy = await newSession();
  await send(busy, "Reply with exactly: hello");
  await wait(busy);
  await sleep(1000);
  w = quietWorld(busy, true);
  mock.setDelay(5000);
  await send(busy, "Reply with exactly: slow");
  await sleep(1500);
  const carryingBefore = carrying();
  const closed2 = await w.engine.quietSweep();
  await w.engine.pumpPosts();
  const card2 = w.live.post("t_q", "outcome");
  check("quiet close in a running turn: topic closed", closed2 === 1, String(closed2));
  check("quiet close in a running turn: the card is held (not posted into the turn)", card2.state === "pending" && (await inbox(busy)).length === 0, JSON.stringify(card2));
  await wait(busy);
  mock.setDelay(0);
  w.state.running.clear();
  w.clock.now += 120_000;
  await w.engine.pumpPosts();
  await sleep(3000);
  check("quiet close in a running turn: once the turn ended the card was posted, exactly once", w.live.post("t_q", "outcome").state === "posted" && (await inbox(busy)).filter((i) => i.id === card2.message_id).length === 1, JSON.stringify(w.live.post("t_q", "outcome")));
  check("quiet close in a running turn: the card started no model request after the turn", carrying() === carryingBefore, `${carrying() - carryingBefore} request(s) carried the card`);
  check("quiet close in a running turn: the chat has exactly the replies the person's messages asked for (hello, slow)", countOf(await records(busy), "assistant") === 2, "");
  const callsBefore = mock.requests.length;
  await send(busy, "Reply with exactly: after");
  await wait(busy);
  check("the next message still reaches the model", mock.requests.length > callsBefore, "");

  // ---- 3. Done from a tool call inside the lead's running turn ----
  const lead = await newSession();
  await send(lead, "Reply with exactly: hello");
  await wait(lead);
  await sleep(1000);
  w = sorted(lead, true);
  const requestsBefore3 = mock.requests.length;
  const carrying3 = carrying();
  let turnEnded = false;
  await send(lead, "Run exactly this shell command and nothing else: sleep 6 . Then reply with exactly: Topic closed.");
  const turn = wait(lead).then(() => (turnEnded = true));
  for (let i = 0; i < 40 && mock.requests.length === requestsBefore3; i++) await sleep(250); // the model asked for the tool: it is running
  await sleep(1500);
  const toolCall = mock.requests.length - requestsBefore3;
  mock.setDelay(4000); // hold the step after the tool, so the transcript can be read while the turn is still running
  const t0 = Date.now();
  const r3 = await w.engine.lead.done({ sessionId: lead, topicId: "t_a", conclusion: "Menus are read.", kind: "done" });
  const tookMs = Date.now() - t0;
  const card3 = w.live.post("t_a", "outcome");
  check("tool-call Done: the turn was running with its tool step", toolCall === 1 && !turnEnded, `requests=${toolCall} ended=${turnEnded}`);
  check("tool-call Done: topic closed", r3.ok === true, JSON.stringify(r3));
  check("tool-call Done: the card was posted before the tool call returned (and the turn is still running)", card3.state === "posted" && !turnEnded, `${JSON.stringify(card3)} ended=${turnEnded} took ${tookMs}ms`);
  let seen = null;
  for (let i = 0; i < 40 && !seen && !turnEnded; i++) {
    seen = (await records(lead)).find((m) => m.id === card3.message_id) ?? null;
    if (!seen) await sleep(250);
  }
  check("tool-call Done: the card is in the transcript BEFORE the turn ends", !!seen && !turnEnded, `seen=${!!seen} ended=${turnEnded}`);
  await turn;
  mock.setDelay(0);
  await sleep(1000);
  const rs3 = (await records(lead)).filter((m) => m.type !== "idle"); // the end-of-run marker is not a message
  const at3 = rs3.findIndex((m) => m.id === card3.message_id);
  const lastAssistant = rs3.map((m) => m.type).lastIndexOf("assistant");
  check("tool-call Done: the card is there exactly once, before Manta's closing text, which is the last message of the turn", rs3.filter((m) => m.id === card3.message_id).length === 1 && at3 >= 0 && at3 < lastAssistant && lastAssistant === rs3.length - 1, rs3.map((m) => m.type).join());
  check("tool-call Done: the turn made exactly its two model calls (tool step, closing text): the card added none", mock.requests.length - requestsBefore3 === 2, `${mock.requests.length - requestsBefore3} request(s)`);
  check("tool-call Done: the model saw the card inside that turn's own second call", carrying() - carrying3 === 1, String(carrying() - carrying3));
  check("tool-call Done: the card is not the turn's answer (the last record is the model's own closing text)", rs3[rs3.length - 1].type === "assistant" && JSON.stringify(rs3[rs3.length - 1]).includes("Topic closed."), rs3[rs3.length - 1]?.type);
  const inboxAfter3 = (await inbox(lead)).filter((i) => i.id === card3.message_id);
  check("tool-call Done: nothing of the card is left waiting in the inbox", inboxAfter3.length === 0, JSON.stringify(inboxAfter3));

  // ---- 4. a quiet close in an idle chat: no model request ----
  const calm = await newSession();
  await send(calm, "Reply with exactly: hello");
  await wait(calm);
  await sleep(1000);
  w = quietWorld(calm, false);
  const before4 = mock.requests.length;
  const closed4 = await w.engine.quietSweep();
  await w.engine.pumpPosts();
  await sleep(2500);
  check("quiet close in an idle chat: closed, card posted once, no model request", closed4 === 1 && w.live.post("t_q", "outcome").state === "posted" && mock.requests.length === before4, `${closed4} ${JSON.stringify(w.live.post("t_q", "outcome"))} ${mock.requests.length - before4} request(s)`);
} catch (e) {
  check("probe ran", false, e?.stack ?? e);
} finally {
  for (const w of world) w.close();
  await sb?.stop?.();
  await mock.close?.();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
