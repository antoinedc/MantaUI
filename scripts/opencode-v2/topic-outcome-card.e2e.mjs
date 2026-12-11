#!/usr/bin/env node
// Probe for the topic outcome card (consolidated work, 3a) on the REAL pinned OpenCode V2 binary, no API spend.
//
//   node scripts/opencode-v2/topic-outcome-card.e2e.mjs
//
// Closing a topic posts a card into its conversation (src/server/topics/outcome.mjs). The card is a record, not a question: it must never start a model
// turn of its own. The REAL topics engine closes topics here (`lead.done`, then the sweep's post pump) and posts through the production
// `oc.postSynthetic`, against a sandboxed opencode with a scripted stand-in for the model that records every request it gets.
//
// Asserts, for a chat that is idle when the topic is closed AND for a chat whose turn is running when it is closed:
//   - no model request ever carries the card ("Topic done: …") on a turn of its own: the model is called exactly as often as the person's own
//     messages need, and the chat has exactly one assistant reply per message the person sent;
//   - the card is admitted exactly once (a retry with the same id adds none) and shows in the transcript exactly once;
//   - a card meant for a running turn waits for it to end (it is admitted only after, never into the turn);
//   - the person's next message still reaches the model, and is the one run that delivers the card.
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

  // ---- 2. a turn running when the topic is closed ----
  const busy = await newSession();
  await send(busy, "Reply with exactly: hello");
  await wait(busy);
  await sleep(1000);
  w = sorted(busy, true);
  mock.setDelay(5000);
  await send(busy, "Reply with exactly: slow");
  await sleep(1500);
  const carryingBefore = carrying();
  const r2 = await w.engine.lead.done({ sessionId: busy, topicId: "t_a", conclusion: "Menus are read.", kind: "done" });
  await w.engine.pumpPosts();
  const card2 = w.live.post("t_a", "outcome");
  check("running turn: topic closed", r2.ok === true, JSON.stringify(r2));
  check("running turn: the card is held (not posted into the turn)", card2.state === "pending" && (await inbox(busy)).length === 0, JSON.stringify(card2));
  await wait(busy);
  mock.setDelay(0);
  w.state.running.clear();
  w.clock.now += 120_000;
  await w.engine.pumpPosts();
  await sleep(3000);
  check("running turn: once the turn ended the card was posted, exactly once", w.live.post("t_a", "outcome").state === "posted" && (await inbox(busy)).filter((i) => i.id === card2.message_id).length === 1, JSON.stringify(w.live.post("t_a", "outcome")));
  check("running turn: the card started no model request after the turn", carrying() === carryingBefore, `${carrying() - carryingBefore} request(s) carried the card`);
  const rs2 = await records(busy);
  check("running turn: the chat has exactly the replies the person's messages asked for (hello, slow)", countOf(rs2, "assistant") === 2, String(countOf(rs2, "assistant")));
  const callsBefore = mock.requests.length;
  await send(busy, "Reply with exactly: after");
  await wait(busy);
  check("the next message still reaches the model", mock.requests.length > callsBefore, "");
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
