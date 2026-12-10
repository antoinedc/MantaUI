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
// id is refused; the topic rules and the topic line reach a project chat's system prompt and not a plain chat's, and the system text is
// byte-identical across the requests of one reply.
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
import { createAgentsEngine } from "../../src/server/agents.mjs";
import { createTopicsLeadRoutes, TOPICS_ONLY } from "../../src/server/topics/leadRoutes.mjs";
import { MODES } from "../../src/shared/autonomyShared.mjs";
import { fakeConfigWriter } from "../../src/server/fixtures/agentConfigFake.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const PLUGIN_DIR = join(ROOT, "docs", "opencode-plugins-v2", "manta");
const TEMPLATES = join(ROOT, "src", "server", "agentTemplates");
const TOKEN = "ab34".repeat(8);

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 700)}` : ""}`);
};
const j = (v) => JSON.stringify(v);

// ---- the scripted model: what it does is a function of the last user text and how many tool results followed it ----
const textOf = (m) => (typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text)).join("\n");
const isResult = (m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result");
const PLANS = {
  "E2E start-promotion": { tool: /topic_start$/, input: { title: "Switch iOS maps to Mapbox?", earlierMessages: 2 } },
  "E2E suggest": { tool: /topic_suggest$/, input: { topicId: "t_menu" } },
  "E2E title": { tool: /topic_title$/, input: { topicId: "t_menu", title: "Read menus into the app" } },
  "E2E done-refused": { tool: /topic_done$/, input: { topicId: "t_menu", conclusion: "Menus are read.", kind: "done" } },
  "E2E done": { tool: /topic_done$/, input: { topicId: "t_menu", conclusion: "Menus are read.", kind: "done" } },
};
const decideFn = (body) => {
  const msgs = body.messages ?? [];
  let last = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "user" && !isResult(msgs[i])) { last = i; break; }
  const text = last >= 0 ? textOf(msgs[last]) : "";
  const plan = Object.entries(PLANS).find(([k]) => text.startsWith(k))?.[1];
  const answered = msgs.slice(last + 1).filter(isResult).length;
  const name = plan ? (body.tools ?? []).map((t) => t.name).find((n) => plan.tool.test(n)) : null;
  if (plan && name && answered === 0) return { kind: "tool", name, input: plan.input };
  return { kind: "text", text: "Noted." };
};

// ---- the stand-in for the topics engine (contract §7 signatures) ----
const world = { chat: null, plain: null, humanTexts: new Set(), textById: new Map() };
const topics = { rows: new Map([["t_menu", { id: "t_menu", title: "Read menus", status: "inProgress" }]]), placed: new Map(), starts: [], suggests: [], dones: [], titles: [], workRunning: true };
const engine = {
  projectChatOf: async (sid) => (sid === world.chat ? { slug: "envie-1", liveSessionId: world.chat } : null),
  topicOfMessage: async (sid, id) => topics.placed.get(id) ?? null,
  lead: {
    start: async (a) => {
      topics.starts.push(a);
      if (topics.placed.has(a.messageId)) return { ok: false, error: `This message is already in "${topics.rows.get(topics.placed.get(a.messageId))?.title}"` };
      topics.rows.set("t_new", { id: "t_new", title: a.title, status: "open" });
      for (const id of [a.messageId, ...(a.messageIds ?? [])]) topics.placed.set(id, "t_new");
      return { ok: true, topicId: "t_new" };
    },
    suggest: async (a) => (topics.suggests.push(a), { ok: true }),
    done: async (a) => {
      topics.dones.push(a);
      return topics.workRunning ? { ok: false, error: "Dev's task is still running" } : { ok: true };
    },
    title: async (a) => (topics.titles.push(a), { ok: true }),
    turnContext: async () => ({ ok: true, current: null, active: [{ id: "t_menu", title: "Read menus", status: "inProgress" }] }),
  },
};

const oc = await import("../../src/server/opencode.mjs");
const scratch = await mkdtemp(join(tmpdir(), "topic-tools-e2e-"));
const base = scratch;
const home = join(base, "home");
const templatesDir = join(base, "templates");
await mkdir(join(home, ".manta", "agents"), { recursive: true });
await mkdir(templatesDir, { recursive: true });
for (const t of ["manta", "dev", "architect"]) await cp(join(TEMPLATES, t), join(templatesDir, t), { recursive: true });

const agents = createAgentsEngine({
  root: join(home, ".manta", "agents"),
  home,
  templatesDir,
  editConfig: fakeConfigWriter({ cfg: { agent: {} }, edits: [], reloads: 0 }),
  reload: async () => ({ ok: true, reloaded: true }),
  log: { warn: () => {} },
  retryDelayMs: 50,
  oc,
  jobSessionState: async () => "none",
  delegate: { startJob: async () => ({ ok: false }), startJobWithApproval: async () => ({ ok: false }), loadRecords: async () => [], loadRecordsStrict: async () => [], settleSeat: async () => ({ ok: true }) },
  tmux: { listProjects: async () => [], newWindow: async () => ({ windowIndex: 3 }), newSession: async () => ({ windowIndex: 0 }), restampSessionId: async () => {} },
  registry: { identify: async () => null, list: async () => [], get: async () => null, lookup: async () => null },
  configGet: async () => ({ chatAutoAllow: true }),
  autonomyPolicy: async () => MODES.balanced,
  listApprovedModels: async () => [],
  syncState: { refreshNow: async () => {} },
  topicsLead: { projectChatOf: (sid) => engine.projectChatOf(sid) },
});
await agents.init();

const routes = createTopicsLeadRoutes({
  engine: () => engine,
  bind: (body, tool) => agents.bindTopicCall(body, tool),
  listMessages: (sid, opts) => oc.listMessages(sid, opts),
  isUserAuthored: (id) => world.humanTexts.has(world.textById.get(id) ?? ""),
  log: { warn: () => {} },
});

const box = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  const url = new URL(req.url, "http://fake");
  const send = (status, body) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "unauthorized" });
  try {
    if (url.pathname === "/api/agents/lead-brief") {
      const r = await agents.leadBrief(url.searchParams.get("sessionID") || "");
      return r.status === "ok" ? send(200, { text: r.text }) : send(503, { error: "unknown" });
    }
    if (url.pathname === "/api/topics/lead/turn-context") {
      const r = await routes.turnContext(url.searchParams.get("sessionID") || "");
      return r.status === "ok" ? send(200, { text: r.text }) : send(503, { error: "unknown" });
    }
    const m = /^\/api\/topics\/lead\/(start|suggest|done|title)$/.exec(url.pathname);
    if (m && req.method === "POST") return send(200, await routes.handle(m[1], JSON.parse(raw)));
  } catch (e) {
    return send(500, { error: String(e?.message ?? e) });
  }
  send(404, { error: `no route ${url.pathname}` });
});
await new Promise((r) => box.listen(0, "127.0.0.1", r));
const boxUrl = `http://127.0.0.1:${box.address().port}`;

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
    if (human) world.humanTexts.add(text);
    await api("POST", `/api/session/${sid}/prompt`, { text });
    await Promise.race([api("POST", `/api/experimental/session/${sid}/wait`), new Promise((_, rej) => setTimeout(() => rej(new Error(`turn timed out: ${text}`)), 60_000))]);
    const messages = await oc.listMessages(sid, { limit: 200 });
    for (const m of messages) if (m.info.role === "user") world.textById.set(m.info.id, (m.parts ?? []).filter((p) => p.type === "text").map((p) => p.text).join("").trim());
    return messages;
  };
  const idOf = (messages, text) => messages.find((m) => m.info.role === "user" && world.textById.get(m.info.id) === text)?.info.id;

  world.chat = await newSession();
  world.plain = await newSession();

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
  check("the reply made two model requests (the tool call, then the closing text)", replyReqs.length === 2, String(replyReqs.length));
  check("the system text is byte-identical across the requests of one reply", replyReqs.length === 2 && sysOf(replyReqs[0]) === sysOf(replyReqs[1]), "");
  check("a project chat's system prompt carries the topic rules", sysOf(replyReqs[0]).includes("## Topics in this chat") && sysOf(replyReqs[0]).includes("topic_start"), sysOf(replyReqs[0]).slice(0, 300));
  check("…and the topic line (no topic yet, the active topics)", sysOf(replyReqs[0]).includes("This message has no topic yet.") && sysOf(replyReqs[0]).includes("t_menu"), "");

  // suggest, title, done (refused, then allowed)
  const aSuggest = await say(world.chat, "E2E suggest");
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
  check("a plain chat's system prompt carries neither the topic rules nor a topic line", !sysOf(plainReq).includes("## Topics in this chat") && !sysOf(plainReq).includes("This message has no topic yet."), "");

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
} catch (e) {
  check("probe ran to completion", false, e?.stack ?? String(e));
} finally {
  await sb?.stop();
  await mock.close();
  await new Promise((r) => box.close(() => r()));
  await rm(scratch, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
