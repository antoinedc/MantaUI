// Side chats put together for index.mjs (spec 2026-12-27-asks-part-2-build): the working conversations, the reader, the `ask_line` tool and
// the list's data, over the box's own services. It is a module of its own so a test can run the real wiring over a made-up box
// (wiring.test.mjs). Nothing here does anything until `asks.lineProjects` names a project.
import { DatabaseSync } from "node:sqlite";
import { createUserStarted } from "../chatCommandRules.mjs";
import { statePath } from "../../shared/paths.mjs";
import { TOOL_SCOPE, withAsksScope } from "../toolScopes.mjs";
import { createListChanges } from "./changes.mjs";
import { CHECKER_ON } from "./checker/index.mjs";
import { createFacts, replyText, wordsOf } from "./checker/packet.mjs";
import { createChecker } from "./checker/queue.mjs";
import { createSessionFacts } from "./engine.mjs";
import { createLineRoute, createLineTool } from "./lineTool.mjs";
import { createAskQuestions } from "./questions.mjs";
import { createAskNotes } from "./notes.mjs";
import { createAsksRead } from "./read.mjs";
import { createModelFor, createReader } from "./reader/queue.mjs";
import { createAskStore } from "./store.mjs";
import { isExplained } from "./text.mjs";
import { createTies } from "./ties.mjs";
import { createAskWork } from "./work.mjs";

/** A delivered file's name, from the deliveries' own store, read only. */
function deliveredName(id) {
  const db = new DatabaseSync(statePath("requests", "deliverables", "receipts.sqlite"), { readOnly: true });
  try {
    return JSON.parse(db.prepare("SELECT data FROM receipt WHERE id=?").get(id)?.data ?? "null")?.label ?? null;
  } finally {
    db.close();
  }
}

/**
 * @param {object} deps
 * @param {object} deps.handle  the request store's `trackerHandle()`
 * @param {ReturnType<import("./engine.mjs").createAsksEngine>} deps.asks  today's record: which projects have side chats on
 * @param {typeof import("../opencode.mjs")} deps.oc
 * @param {object} deps.handoff  the handoff engine
 * @param {object} deps.delegate  the job engine
 * @param {object} deps.agents  the agents engine
 * @param {object} deps.promptOrigins
 * @param {object} deps.correlator  the command correlator
 * @param {(id: string) => Promise<object|null>} deps.card  one stored question card
 * @param {(id: string, messageID: string) => Promise<{ok: boolean, error?: string, question?: object}>} deps.answerRecommended
 * @param {() => object[]} deps.itemWaits  the tracker's questions that wait for the user
 * @param {() => Promise<object[]>} deps.openCards  every card that waits for the user; throws when they can't be read
 * @param {(sessionID: string) => boolean} deps.hidden  a conversation no user can open (the tracker's)
 * @param {() => Iterable<string>} deps.runningSessions
 * @param {(event: {kind: string, payload: object}) => void} deps.publish
 * @param {(listener: (event: object) => void) => void} deps.subscribe  the bus publish goes to
 * @param {ReturnType<import("../conversationWork.mjs").createConversationWork>} deps.conversationWork
 * @param {Function} deps.landed  the box's landed check (agents.mjs `createLandedCheck`), for the line checker
 * @param {(project: string) => Promise<string>} deps.rules  the project's written rules (projectRules.mjs), for the line checker
 */
export function createSideChats({
  handle, asks, oc, handoff, delegate, agents, promptOrigins, correlator, card, answerRecommended, itemWaits, openCards, hidden, runningSessions, publish, subscribe, readJsonBody, respondJson,
  conversationWork, landed, rules, checkerOn = CHECKER_ON, checkLimitMs, deliveryOf = deliveredName, now, warn = console.warn,
}) {
  const { lineEnabled, lineProjects } = asks;
  const thread = (sid) => handoff.thread(sid);
  const userStarted = createUserStarted({ promptOrigins, correlator });
  const facts = createSessionFacts({ classifySession: (sid) => agents.classifySession(sid), projectScope: (sid) => agents.projectScope(sid) });
  const runs = () => delegate.loadRecordsStrict();

  const held = () => questions.heldByAsk(); // (built below, over `work`)

  const work = createAskWork({
    held,
    handle, lineEnabled, lineProjects, thread, userStarted, commandOf: (id) => correlator.originOf(id),
    readMessage: (sid, id) => oc.getMessage(sid, id), readMessageStrict: (sid, id) => oc.readMessageStrict(sid, id),
    listInbox: (sid) => oc.listInbox(sid), readSession: (sid) => oc.readSession(sid), createSession: (args) => oc.createSession(args),
    now, send: (args) => handoff.admitPrompt(args), postSynthetic: (sid, body) => handoff.admitSynthetic(sid, body),
    isRunning: async (sid) => (await oc.getSessionStatus(sid)) !== "idle",
    inBackground: (sid) => conversationWork.background(sid),
    runs, repointSessions: (args) => delegate.repointSessions(args), card, publish, warn,
    inProject: async (sid, project) => (await facts(sid)).project === project,
    projectFolder: async (project) => (await agents.registeredFoldersOf(project))[0] ?? null,
    noteBody: (id, target) => notes.body(id, target),
  });

  const notes = createAskNotes({
    store: createAskStore({ handle }), work, thread, lineProjects, lineEnabled, listInbox: (sid) => oc.listInbox(sid),
    readMessageStrict: (sid, id) => oc.readMessageStrict(sid, id), cancelInbox: (sid, id) => oc.cancelInboxItem(sid, id), warn,
  });

  const reader = createReader({
    generate: (a) => oc.generateTextStrict(a), store: createAskStore({ handle }), listMessages: (sid, o) => oc.listMessages(sid, o),
    modelFor: createModelFor({ listModels: () => oc.listModels(), lastUsedModel: (sid) => oc.lastUsedModel(sid) }),
    // With side chats off everywhere, a send doesn't even have its conversation looked up.
    lineEnabled, facts: async (sid) => ((await lineProjects()).length ? facts(sid) : { led: false, project: null, own: false }),
    thread, publish, warn,
  });

  const questions = createAskQuestions({ handle, lineProjects, thread, mainOf: work.mainOf, card, itemWaits });
  /** The reader as the box calls it: an accepted message is also noted in the main conversation when it was written in a line. */
  const accepted = {
    ...reader,
    noteAccepted(message) {
      reader.noteAccepted(message);
      notes.noteAccepted(message);
    },
  };

  const lineTool = createLineTool({
    handle, work, reader, questions, answerRecommended, lineProjects, trialProjects: () => asks.trialProjects(), facts,
    listMessages: (sid, o) => oc.listMessages(sid, o), timeline: (sid, o) => oc.listRawTimeline(sid, o), userStarted, thread, publish,
    readMessage: (sid, id) => oc.getMessage(sid, id), warn,
  });

  const asksRead = createAsksRead({
    store: createAskStore({ handle }), lineEnabled, publish, runs, card, openCards, hidden,
    liveSession: (sid) => handoff.resolveAdmissionTarget(sid).target, askOfSession: work.askOfSession, readSession: (sid) => oc.readSession(sid),
    runningSessions, finishes: (project) => work.finishes(project), held,
    inBackground: (sid) => conversationWork.background(sid), completedSince: (sid, at) => conversationWork.completedSince(sid, at),
  });

  const ties = createTies({ store: createAskStore({ handle }), lineProjects, timeline: (sid, o) => oc.listRawTimeline(sid, o), publish, askOfSession: work.askOfSession, runs });
  const tieLoose = (sid) => ties.tieLoose(sid).catch((e) => warn(`[asks] couldn't tie what ${sid} made to a line:`, e?.message ?? e));
  const factsStore = createAskStore({ handle });
  const { factsOf } = createFacts({
    handle, store: factsStore, runs, card, landed, deliveryOf, now,
    folderOf: async (project) => (await agents.registeredFoldersOf(project))[0] ?? null,
  });
  const checker = createChecker({
    on: checkerOn, held, limitMs: checkLimitMs, handle, store: factsStore, work, factsOf, rules, lineProjects, thread, publish, tieLoose, now, warn,
    generate: (a) => oc.generateTextStrict(a),
    modelFor: createModelFor({ listModels: () => oc.listModels(), lastUsedModel: (sid) => oc.lastUsedModel(sid) }),
    readMessage: async (sid, id) => {
      for (const s of thread(sid).parts.map((p) => p.sessionId).reverse()) {
        const m = await oc.getMessage(s, id);
        if (m) return wordsOf(m);
      }
      return null;
    },
    replyOf: (sid, messageID) => replyText((s, o) => oc.listMessages(s, o), sid, messageID),
    isRunning: async (sid) => (await oc.getSessionStatus(sid)) !== "idle", listInbox: (sid) => oc.listInbox(sid),
  });
  let commanding = null; // the conversation whose command the event being read starts or ends
  const listChanged = createListChanges({ store: createAskStore({ handle }), askOfSession: work.askOfSession, lineProjects, lineEnabled, publish, tieLoose, checker, commandOf: () => commanding, held, card });
  subscribe((evt) => {
    commanding = conversationWork.observe(evt); // (before the list is told, so its next read is a fresh one)
    void listChanged(evt).catch((e) => warn("[asks] couldn't tell whether the list changed:", e?.message ?? e));
    commanding = null;
  });

  /** The open line whose working conversation `sid` is now, or null. */
  const openLineOf = async (sid) => {
    const a = work.askOfSession(sid);
    if (!a || a.state !== "open" || !a.work_session || !(await lineEnabled(a.project_slug))) return null;
    return thread(a.work_session).liveSessionId === sid ? a : null;
  };

  return {
    work,
    reader: accepted,
    lineTool,
    questions,
    asksRead,
    /** A pull request merged (agentMerge.mjs). */
    onMerged: async (merge) => {
      const line = await ties.onMerged(merge);
      checker.note([line], "merge");
    },
    checker,
    lineRoute: createLineRoute({ tool: lineTool, readJsonBody, respondJson, warn }),
    /** The correlator tied a message to its slash command: only now is it known to be one, so it is read now. */
    noteCommand({ sessionId, messageID, name, arguments: args }) {
      if (correlator.isUserCommand(sessionId, messageID)) accepted.noteAccepted({ sessionId, messageId: messageID, text: `/${name} ${args}`.trim() });
    },
    /**
     * Asked by the launch routes before anything starts, with the request's body: the sentence that refuses it, or null. When it can't be
     * told which conversation this is, a launch that names an ask is refused too.
     */
    async launchRefusal(body) {
      try {
        return await lineTool.launchRefusal({ sessionID: body?.sessionID, ask: body?.ask, project: body?.project });
      } catch (e) {
        warn("[asks] couldn't check a launch that names an ask:", e?.message ?? e);
        return "Couldn't check which conversation this is, so nothing was started. Try again";
      }
    },
    /** The main conversation a working conversation's launch belongs to (itself otherwise): it lends its workspace. */
    mainOf: (sid) => work.mainOf(sid),
    /** `toolSet`'s answer with both asks groups this conversation gets. */
    async toolScope(result, sessionID) {
      return withAsksScope(await withAsksScope(result, sessionID, asks.offeredTo), sessionID, lineTool.offeredTo, TOOL_SCOPE.askLine);
    },
    /** For the chat supervisor: a working conversation of an open line, supervised like a chat Manta leads. */
    async supervisedChat(sid) {
      const a = await openLineOf(sid);
      return a ? { kind: "side", project: a.project_slug } : null;
    },
    /** The unfinished line of this working conversation, or null. `asking`: it waits for the user, or says why nothing moves. */
    async openLine(sid) {
      const a = await openLineOf(sid);
      if (!a) return null;
      if (isExplained(a, Date.now()) || held().has(a.id)) return { title: a.title, asking: true };
      for (const l of work.family(a.id).flatMap((id) => createAskStore({ handle }).linksOfAsk(id))) {
        if (l.kind === "card" && (await card(l.ref))?.state === "open") return { title: a.title, asking: true };
      }
      return { title: a.title, asking: false };
    },
    /** Where working conversations are now, for the watcher of commands killed by a restart. Unreadable: the others are still watched. */
    async workSessions() {
      try {
        return await work.workSessions();
      } catch (e) {
        warn("[asks] couldn't list the working conversations:", e?.message ?? e);
        return [];
      }
    },
  };
}
