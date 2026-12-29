// Side chats as index.mjs wires them: the real engines and stores over a made-up box (conversations, model, runs). Invented data.
import { mapTimeline } from "../../shared/opencodeV2.mjs";
import { createAsksEngine, createSessionFacts } from "../asks/engine.mjs";
import { part } from "../asks/reader/examples.fixture.mjs";
import { createAskStore } from "../asks/store.mjs";
import { createSideChats } from "../asks/wiring.mjs";
import { createConversationWork } from "../conversationWork.mjs";
import { createBus } from "../events.mjs";
import { createThreadResolver } from "../handoff/thread.mjs";
import { askStores } from "./askStores.mjs";

export const PROJECT = "acme-shop";
export const DIR = "/home/sam/acme-shop";
export const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const oneLine = JSON.stringify({ parts: [part([1], "request", "Sell gift cards", { title: "Gift cards" })] });

export function box(t, { lines = [PROJECT], trial = [], wiring = () => ({}) } = {}) {
  const { store, origins } = askStores(t, "asks-wired-");
  const w = { clock: Date.now(), sessions: {}, events: [], generated: [], classified: [], warnings: [], cards: {}, jobs: [], folders: [DIR], running: [], busy: [], commands: new Map(), answer: oneLine, shells: [] };
  const session = (id) => (w.sessions[id] ??= { id, records: [], calls: [], inbox: [], time: { updated: w.clock } });
  const thread = (sid) => createThreadResolver({ records: {}, links: {} })(sid);
  const classifySession = async (sid) => {
    w.classified.push(sid);
    return "led";
  };
  // Manta's own chat reaches everything; a conversation created for a line reaches what its folder belongs to
  const projectScope = async (sid) => {
    const folder = w.sessions[sid]?.created?.directory ?? w.sessions[sid]?.folder ?? DIR;
    return sid === "ses_own" || folder !== DIR ? { kind: "all" } : { kind: "project", project: PROJECT };
  };
  w.projectScope = projectScope;
  const messages = (sid) => [...mapTimeline(session(sid).records.filter((r) => r.type === "user"), { sessionID: sid }), ...session(sid).calls];
  const oc = {
    getMessage: async (sid, id) => messages(sid).find((m) => m.info.id === id) ?? null,
    readMessageStrict: async (sid, id) => ({ state: session(sid).records.some((r) => r.id === id) ? "found" : "missing" }),
    listInbox: async (sid) => session(sid).inbox,
    readSession: async (sid) => (w.sessions[sid] ? { state: "found", session: { directory: w.sessions[sid].folder ?? DIR, time: w.sessions[sid].time } } : { state: "missing" }),
    createSession: async (args) => void Object.assign(session(args.id), { created: args }),
    getSessionStatus: async (sid) => (w.busy.includes(sid) ? "busy" : "idle"),
    generateTextStrict: async (a) => {
      w.generated.push(a);
      return typeof w.answer === "function" ? w.answer(a) : w.answer;
    },
    listMessages: async (sid) => messages(sid),
    listRawTimeline: async (sid) => session(sid).records,
    listModels: async () => [{ providerID: "anthropic", id: "claude-opus-5-6" }],
    lastUsedModel: async () => null,
  };
  const handoff = {
    thread,
    resolveAdmissionTarget: (sid) => ({ target: sid }),
    admitPrompt: async (args) => void session(args.sessionId).records.push({ id: args.messageID, type: "user", text: args.text, time: { created: ++w.clock } }),
    // posted to an idle conversation with `resume`, it is promoted at once and starts a reply
    admitSynthetic: async (sid, body) => void session(sid)[body.resume ? "records" : "inbox"].push({ type: "synthetic", ...body }),
  };
  const config = { asks: { lineProjects: lines, trialProjects: trial } };
  const correlator = { originOf: (id) => w.commands.get(id) ?? null, isUserCommand: (_sid, id) => w.commands.has(id) };
  const card = async (id) => w.cards[id] ?? null;
  w.bus = createBus();
  const publish = (e) => w.events.push(e);
  w.engine = createAsksEngine({
    handle: store.trackerHandle(), configGet: async () => config, facts: createSessionFacts({ classifySession, projectScope }),
    listMessages: oc.listMessages, timeline: oc.listRawTimeline, userStarted: () => true, commandOf: correlator.originOf, thread,
    runs: async () => w.jobs, card, publish,
  });
  w.deps = () => ({
    handle: store.trackerHandle(), asks: w.engine, oc, handoff, delegate: { loadRecordsStrict: async () => w.jobs, repointSessions: async () => 0 },
    agents: { classifySession, projectScope, registeredFoldersOf: async () => w.folders }, promptOrigins: origins, correlator, card, openCards: async () => [], hidden: () => false, runningSessions: () => w.running, publish, subscribe: (fn) => w.bus.subscribe(fn),
    conversationWork: createConversationWork({
      listRunningShells: async () => w.shells, readSession: oc.readSession, readLastTurnEnd: async () => null, chainOf: (sid) => [sid], subagentRunning: () => false,
    }),
    readJsonBody: async () => ({}), respondJson: () => {}, warn: (...a) => w.warnings.push(a.join(" ")), ...wiring(w),
  });
  w.side = createSideChats(w.deps());
  w.handle = store.trackerHandle();
  /** The same box after a restart: the pieces are put together again over the same store. */
  w.restart = () => (w.side = createSideChats(w.deps()));
  w.asks = createAskStore({ handle: store.trackerHandle() });
  w.session = session;
  let n = 0;
  /** The user sends a message: recorded as theirs and in the conversation. `tell`: opencode's send hook tells the reader. */
  w.says = (text, sid = "ses_main", { tell = true } = {}) => {
    const id = `msg_user${++n}`;
    session(sid).records.push({ id, type: "user", text, time: { created: ++w.clock } });
    origins.record({ messageID: id, sessionID: sid, origin: "user" });
    if (tell) w.side.reader.noteAccepted({ sessionId: sid, messageId: id, text });
    return id;
  };
  /** One `ask_line` call of the reply that answers the conversation's newest message. */
  w.call = async (sid, ops) => {
    const messageID = `msg_reply${++n}`;
    const callID = `call_${n}`;
    session(sid).records.push({ id: messageID, type: "assistant", content: [], time: { created: ++w.clock } });
    session(sid).calls.push({ info: { id: messageID, role: "assistant" }, parts: [{ type: "tool", tool: "ask_line", callID, state: { status: "running", input: { ops } } }] });
    return w.side.lineTool.apply({ sessionID: sid, messageID, callID, ops });
  };
  return w;
}
