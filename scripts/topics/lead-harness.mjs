// A stand-in box for the topic tools' probes (consolidated work, phase 3c): scripts/opencode-v2/topic-tools.e2e.mjs and
// scripts/topics/lead-rules-eval.mjs. Not a test file, never a live Manta server.
//
// It serves what the `manta` plugin asks of a box — the lead brief, the topic line and the four topic routes — with the REAL code behind them:
// the agents engine (`leadBrief`, `bindTopicCall`, reading the sandbox's own transcript through src/server/opencode.mjs) and the real topic routes
// (src/server/topics/leadRoutes.mjs). The topics engine of phase 3a is a stand-in unless a probe swaps in the real one with `useEngine(engine)`: an
// in-memory stand-in with the signatures of contract §7 by default.
// Everything the plugin posts is recorded in `requests`.

import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLeadAgentsEngine } from "../../src/server/fixtures/leadAgentsEngine.mjs";
import { createTopicsLeadRoutes } from "../../src/server/topics/leadRoutes.mjs";

const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "server", "agentTemplates");
export const DEFAULT_ACTIVE = [{ id: "t_menu", title: "Read menus", status: "inProgress" }];

/**
 * @param {{ oc: any, token: string }} a  `oc`: src/server/opencode.mjs already pointed at the sandbox (`_setApiBase`)
 */
export async function createLeadHarness({ oc, token }) {
  const world = {
    projectChats: new Set(), // sessions the topics engine says are a project's chat
    background: new Set(), // texts of messages no person typed
    textById: new Map(), // message id → its text (filled by noteMessages)
    active: new Map(), // session id → the project's other active topics shown in its topic line (default DEFAULT_ACTIVE)
    briefExtra: new Map(), // session id → text appended to its lead brief (a stand-in for the project briefing the knowledge layer adds)
  };
  const topics = {
    rows: new Map([["t_menu", { id: "t_menu", title: "Read menus", status: "inProgress" }]]),
    placed: new Map(),
    starts: [],
    suggests: [],
    dones: [],
    titles: [],
    workRunning: true,
  };
  const requests = [];

  // contract §7a: a topic that is not in the bound chat's project is refused, whoever asks
  const NOT_HERE = { ok: false, error: "That topic isn't in this chat." };
  const hasTopic = (sid, topicId) => topics.rows.has(topicId) || (world.active.get(sid) ?? DEFAULT_ACTIVE).some((t) => t.id === topicId);
  const standIn = {
    projectChatOf: async (sid) => (world.projectChats.has(sid) ? { slug: "envie-1", liveSessionId: sid } : null),
    topicOfMessage: async (_sid, id) => topics.placed.get(id) ?? null,
    lead: {
      start: async (a) => {
        topics.starts.push(a);
        if (topics.placed.has(a.messageId)) return { ok: false, error: `This message is already in "${topics.rows.get(topics.placed.get(a.messageId))?.title}"` };
        topics.rows.set("t_new", { id: "t_new", title: a.title, status: "open" });
        for (const id of [a.messageId, ...(a.messageIds ?? [])]) topics.placed.set(id, "t_new");
        return { ok: true, topicId: "t_new" };
      },
      suggest: async (a) => (topics.suggests.push(a), hasTopic(a.sessionId, a.topicId) ? { ok: true } : NOT_HERE),
      done: async (a) => (topics.dones.push(a), !hasTopic(a.sessionId, a.topicId) ? NOT_HERE : topics.workRunning ? { ok: false, error: "Dev's task is still running" } : { ok: true }),
      title: async (a) => (topics.titles.push(a), hasTopic(a.sessionId, a.topicId) ? { ok: true } : NOT_HERE),
      turnContext: async ({ sessionId, messageId }) => ({
        ok: true,
        current: topics.placed.has(messageId) ? topics.rows.get(topics.placed.get(messageId)) : null,
        active: world.active.get(sessionId) ?? DEFAULT_ACTIVE,
      }),
    },
  };

  let engine = standIn; // what the routes and the agents engine ask; `useEngine` swaps it
  const scratch = await mkdtemp(join(tmpdir(), "topic-lead-harness-"));
  const home = join(scratch, "home");
  const templatesDir = join(scratch, "templates");
  await mkdir(join(home, ".manta", "agents"), { recursive: true });
  await mkdir(templatesDir, { recursive: true });
  for (const t of ["manta", "dev", "architect"]) await cp(join(TEMPLATES, t), join(templatesDir, t), { recursive: true });
  const agents = createLeadAgentsEngine({ root: join(home, ".manta", "agents"), home, templatesDir, oc, retryDelayMs: 50, topicsLead: { projectChatOf: (sid) => engine.projectChatOf(sid) } });
  await agents.init();

  const routes = createTopicsLeadRoutes({
    engine: () => engine,
    bind: (body, tool) => agents.bindTopicCall(body, tool),
    listMessages: (sid, opts) => oc.listMessages(sid, opts),
    backgroundWhy: (list) => new Map(list.map((m) => [m.id, world.background.has(m.text) ? "origin:plugin" : null])),
    log: { warn: () => {} },
  });

  const box = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://fake");
    const send = (status, body) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
    try {
      const sid = url.searchParams.get("sessionID") || "";
      if (url.pathname === "/api/agents/lead-brief") {
        const r = await agents.leadBrief(sid);
        if (r.status !== "ok") return send(503, { error: "couldn't classify this chat right now" });
        const extra = world.briefExtra.get(sid);
        return send(200, { text: r.text && extra ? `${r.text.trimEnd()}\n\n${extra}\n` : r.text });
      }
      if (url.pathname === "/api/topics/lead/turn-context") {
        const r = await routes.turnContext(sid);
        return r.status === "ok" ? send(200, { text: r.text }) : send(503, { error: "couldn't read the topic context right now" });
      }
      const op = /^\/api\/topics\/lead\/(start|suggest|done|title)$/.exec(url.pathname)?.[1];
      if (op && req.method === "POST") {
        const body = JSON.parse(raw);
        requests.push({ tool: `topic_${op}`, sessionID: body.sessionID, input: body });
        return send(200, await routes.handle(op, body));
      }
      if (url.pathname === "/api/agents/handoff" && req.method === "POST") {
        const body = JSON.parse(raw);
        requests.push({ tool: "agent_handoff", sessionID: body.sessionID, input: body });
        return send(200, { ok: true, jobId: "simulated-job", agentName: "Dev" }); // the box's handoff is another task's; the eval only records it
      }
    } catch (e) {
      return send(500, { error: String(e?.message ?? e) });
    }
    send(404, { error: `no route ${url.pathname}` });
  });
  await new Promise((r) => box.listen(0, "127.0.0.1", r));

  return {
    url: `http://127.0.0.1:${box.address().port}`,
    world,
    topics,
    agents,
    requests,
    /** Answer the topic routes from this engine (the real one, `createTopicsEngine`'s) instead of the stand-in; `useEngine(null)` goes back. */
    useEngine(next) {
      engine = next ?? standIn;
    },
    /** Teach the harness the text of each message of a chat (it tells background messages from the founder's by text). */
    noteMessages(messages) {
      for (const m of messages) if (m.info.role === "user") world.textById.set(m.info.id, (m.parts ?? []).filter((p) => p.type === "text").map((p) => p.text).join("").trim());
    },
    idOf: (messages, text) => messages.find((m) => m.info.role === "user" && world.textById.get(m.info.id) === text)?.info.id,
    async close() {
      await new Promise((r) => box.close(() => r()));
      await rm(scratch, { recursive: true, force: true });
    },
  };
}
