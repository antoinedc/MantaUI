// The `ask_line` tool (spec 2026-12-27-asks-part-2-build §2-4), behind POST /api/asks/line: how the main conversation and an ask's
// working conversation read and change the list where side chats are on. This file checks who may do what; work.mjs does what reaches a
// conversation. A call is all or nothing: every operation is planned first, then all are written in one transaction.
import { createHash } from "node:crypto";
import Ajv from "ajv";
import { splitAttachedFiles } from "../../shared/attachedFiles.mjs";
import { replyInputs } from "../chatCommandRules.mjs";
import { canonical, verifyRequestCall } from "../requests/delivery.mjs";
import { RequestError, refuse, requireObject, requireString } from "../requests/errors.mjs";
import { ENDED_SHOWN_MS } from "./engine.mjs";
import { createAskStore } from "./store.mjs";
import { messageText } from "./reader/packet.mjs";
import { NOW_MAX, TITLE_MAX, asksDecision, isExplained, lineNoteText, textProblem } from "./text.mjs";
import { askOfSession, closedPart, partLeft, readerChoice, readingOf } from "./work.mjs";

export const READ_WAIT_MS = 20_000;
const LIST_MAX = 100;
const TIMELINE_PAGES = 5;
const TEXT_SHOWN = 200;
const NOTE_MAX = 5; // messages and lines nothing started on that the per-reply note names, newest first
const NOTE_SINCE_MS = 24 * 60 * 60 * 1000; // older unfiled messages are not brought up again
const NOTE_READ_MS = 700; // for the words of the messages: the whole note has 1.5 s
export const LAUNCH_IN_LINE =
  'Nothing was started: each ask is worked on in its own side chat. Use ask_line with {op:"start", ask, brief} so the work runs in that line (a line that already has its conversation takes the user\'s message with add).';
const BOTH = ["main", "work"];
const MAIN = ["main"];

const str = (maxLength) => ({ type: "string", minLength: 1, maxLength });
const messages = { type: "array", minItems: 1, maxItems: 10, items: str(200) };
const ask = str(200);
const shown = (text) => (text.length > TEXT_SHOWN ? `${text.slice(0, TEXT_SHOWN)}…` : text);

/**
 * @param {object} deps
 * @param {object} deps.handle  the request store's `trackerHandle()`
 * @param {ReturnType<import("./work.mjs").createAskWork>} deps.work
 * @param {{settled: (messageIds: string[], waitMs: number) => Promise<object[]>}|null} [deps.reader]  absent: nothing is read
 * @param {ReturnType<import("./questions.mjs").createAskQuestions>} deps.questions
 * @param {(cardId: string, messageID: string) => Promise<{ok: boolean, error?: string, question?: object}>} deps.answerRecommended
 * @param {() => Promise<string[]>} deps.lineProjects  the projects with side chats on
 * @param {() => Promise<string[]>} [deps.trialProjects]  the projects of the hidden trial, which keeps the `ask` tool
 * @param {(sessionID: string) => Promise<{led: boolean, project: string|null, own: boolean}>} deps.facts
 * @param {(sessionID: string, opts: object) => Promise<object[]>} deps.listMessages  for the verified-call check
 * @param {(sessionID: string, messageID: string) => Promise<object|null>} deps.readMessage  one `{info, parts}`, for the note
 * @param {(sessionID: string, opts: object) => Promise<object[]>} deps.timeline  the newest raw records, oldest first
 * @param {(messageID: string, sessionID: string) => boolean} deps.userStarted
 * @param {(sessionID: string) => {parts: {sessionId: string}[]}} deps.thread
 * @param {(event: {kind: string, payload: object}) => void} deps.publish
 */
export function createLineTool({ handle, work, reader = null, questions, answerRecommended, lineProjects, trialProjects = async () => [], facts, listMessages, readMessage, timeline, userStarted, thread, publish, now = Date.now, warn = console.warn }) {
  const store = createAskStore({ handle, now });
  const parts = (sid) => thread(sid).parts.map((p) => p.sessionId);
  const title = (value) => checked(value, TITLE_MAX, "title");
  function checked(value, max, what) {
    const problem = textProblem(value, max);
    if (problem) refuse("invalid_input", `That ${what} was refused: ${problem}`);
    return value.trim();
  }

  /**
   * Who is calling: null when the conversation takes no part. `role` "work": the working conversation of the ask `mine`, whose list is
   * that ask's project; "main": a chat Manta leads, on its project (Manta's own chat: every project that is on).
   */
  async function callerOf(sessionID) {
    const on = await lineProjects();
    if (!on.length) return null;
    const f = await facts(sessionID);
    if (!f.led) return null;
    const mine = askOfSession(store, thread, sessionID);
    // Manta's own chat would get both tools while a trial project exists: it keeps only `ask` and its rules (§6).
    if (!mine && f.own && (await trialProjects()).length) return null;
    const projects = mine ? on.filter((p) => p === mine.project_slug) : f.own ? on : on.filter((p) => p === f.project);
    return projects.length ? { sessionID, role: mine ? "work" : "main", mine: mine?.id ?? null, projects, own: !mine && f.own } : null;
  }
  /** "main", "work", or null: does this conversation get the tool, and which rules? Throws when it can't be told. */
  const roleOf = async (sessionID) => (await callerOf(sessionID))?.role ?? null;
  const offeredTo = async (sessionID) => !!(await roleOf(sessionID));

  /**
   * Why a launch (handoff, delegate, another round) that names an ask can't start, or null: from the main conversation the work runs in the
   * ask's line. From Manta's own chat, which is no one project's, that is when the launch or the named ask belongs to a side-chat project.
   */
  async function launchRefusal({ sessionID, ask: named, project } = {}) {
    const name = typeof named === "string" ? named.trim().toLowerCase() : "";
    if (!name || !sessionID) return null;
    const caller = await callerOf(sessionID);
    if (caller?.role !== "main") return null;
    if (!caller.own || caller.projects.includes(project)) return LAUNCH_IN_LINE;
    const lined = caller.projects.includes(store.survivor(named.trim())?.project_slug)
      || caller.projects.some((p) => store.openAsks(p, -1).some((a) => a.title.trim().toLowerCase() === name));
    return lined ? LAUNCH_IN_LINE : null;
  }

  function askIn(caller, id) {
    const a = store.survivor(id);
    if (!a || !caller.projects.includes(a.project_slug)) refuse("not_found", `There is no ask ${id} here`, 404);
    return a;
  }
  /** Is the caller this ask's working conversation (through handoffs)? */
  const runs = (caller, a) => caller.role === "work" && !!a.work_session && parts(caller.sessionID).includes(a.work_session);
  /** A working conversation changes its own ask only. */
  function ownLine(caller, id) {
    const a = askIn(caller, id);
    if (caller.role === "work" && !runs(caller, a)) refuse("invalid_input", `${a.id} is handled in another conversation`, 409);
    return a;
  }

  /** The words of a user's message, or "" when they can't be had in time: the note then names it by its id. */
  async function wordsOf(sessionId, messageId) {
    let timer;
    const late = new Promise((r) => (timer = setTimeout(r, NOTE_READ_MS, null)));
    try {
      const m = await Promise.race([readMessage(sessionId, messageId), late]);
      return m ? splitAttachedFiles(messageText(m)).text : "";
    } catch (e) {
      warn(`[asks] couldn't read ${messageId} for the note:`, e?.message ?? e);
      return "";
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * What is left of the recent readings of this conversation's own messages: failed ones nobody filed, and parts the reader left unfiled.
   * Another conversation's can't be filed from here: Manta's own chat sees every project, and each project's names its own.
   */
  function leftUnfiled({ sessionID, projects }) {
    const mine = parts(sessionID);
    const out = [];
    for (const row of store.leftReadings(now() - NOTE_SINCE_MS)) {
      if (out.length >= NOTE_MAX) break;
      if (!projects.includes(row.project_slug) || !mine.includes(row.session_id)) continue;
      const at = { sessionId: row.session_id, id: row.message_id };
      const tied = store.tiedTo(row.message_id);
      if (row.state === "failed") {
        if (!tied.length) out.push(at);
        continue;
      }
      const decided = JSON.parse(row.decided ?? "null");
      if (partLeft(store, row.message_id, decided)) out.push({ ...at, text: readerChoice(decided).unfiled.flatMap((u) => u.sentences).join(" "), part: true });
    }
    return out.reverse();
  }

  /**
   * The per-reply note (§1), for the main conversation only: what is left to file and lines nothing has started on. Lines that stand
   * still without saying why are the sweep's to pick up (work.mjs). "" for every other conversation.
   */
  async function noteFor(sessionID) {
    const caller = await callerOf(sessionID);
    if (caller?.role !== "main") return "";
    const unfiled = await Promise.all(leftUnfiled(caller).map(async (m) => (m.part ? m : { ...m, text: await wordsOf(m.sessionId, m.id) })));
    const quiet = caller.projects
      .flatMap((p) => store.openAsks(p, -1))
      .filter((a) => !a.work_session && !a.now_text && !isExplained(a, now()) && !store.linksOfAsk(a.id).some((l) => l.kind === "run"))
      .sort((a, b) => b.updated_at - a.updated_at);
    // An open card says why nothing moves, its own or one of this conversation's that no line holds.
    const idle = [];
    for (const a of quiet) {
      if (idle.length >= NOTE_MAX) break;
      if (!(await questions.openCards(a.id)).length && !(await work.looseCard(a.home_session))) idle.push(a);
    }
    return lineNoteText({ unfiled, idle, withProject: caller.own });
  }

  /** The user's messages an `open` or `none` is about: those named, else the one this reply answers. */
  async function messagesFor(o, ctx) {
    let ids = o.messages;
    if (!ids) {
      const answered = await ctx.answered();
      if (answered.length !== 1) {
        refuse("which_message", `Name the user's message in "messages", by its id${answered.length ? `: ${answered.map((m) => m.id).join(", ")}` : ""}`, 409);
      }
      ids = [answered[0].id];
    }
    return Promise.all([...new Set(ids)].map((id) => work.named(id, ctx.caller.sessionID)));
  }
  /**
   * Manta files a message only when nothing reads it or its reading failed. `opening`: the title of an `open`, which is also allowed
   * when the reader left part of the message unfiled, once per title, so that wish isn't lost.
   */
  function refuseRead(messageId, opening = null) {
    const { state, decided } = readingOf(store, messageId);
    if (state === "pending") refuse("invalid_input", `${messageId} is still being read: call lines, then decide`, 409);
    if (state !== "done") return;
    const { opened, joined, unfiled } = readerChoice(decided);
    if (opening !== null && unfiled.length) {
      const same = (a) => a.title.trim().toLowerCase() === opening.toLowerCase();
      const there = store.recentAsks(store.reading(messageId).project_slug, -1).find((a) => same(a) && store.messagesOf(a.id).some((m) => m.message_id === messageId));
      if (!there) return;
      const kept = store.survivor(there.id);
      refuse("invalid_input", `${messageId} already has that line: ${kept.id} "${kept.title}"`, 409);
    }
    const has = [...opened, ...joined].map((x) => store.survivor(x.ask)).map((a) => `${a.id} "${a.title}"`);
    refuse("invalid_input", `${messageId} is already filed: ${has.length ? has.join(", ") : "it asks for nothing new"}`, 409);
  }
  /** Inside the writing transaction: the reading is Manta's from here on, so a late reading opens nothing. */
  function claim(m, project, opening = null) {
    refuseRead(m.messageId, opening);
    const { state } = readingOf(store, m.messageId);
    if (state === "none") store.addReading({ messageId: m.messageId, sessionId: m.sessionId, project, state: "lead" });
    else if (state === "failed") store.moveReading(m.messageId, "failed", { state: "lead" });
  }

  const view = (id) => {
    const a = store.survivor(id);
    return { ask: a.id, project: a.project_slug, title: a.title, state: a.state };
  };
  /** A plan of work.mjs, answered with the ask as it then is. `conversation`: what was sent to, to say whether it went out. */
  const planned = (op, p, { sends = false } = {}) => ({
    project: p.project,
    commit: () => {
      const out = p.commit();
      return { op, ...out, ...view(out.ask) };
    },
    ...(sends ? { sendsTo: (result) => p.conversation ?? result.ask } : {}),
  });
  const tied = (p, copies) => ({
    ...p,
    commit: () => {
      const out = p.commit();
      for (const m of copies) store.decide(m.messageId, out.ask, m.sessionId, "added");
      return out;
    },
  });

  async function planLines(_o, ctx) {
    const { caller } = ctx;
    const answered = await ctx.answered();
    const ids = answered.map((m) => m.id);
    // What is written inside a line isn't read, so there is nothing to wait for there.
    const readings = reader && ids.length && caller.role === "main" ? await reader.settled(ids, READ_WAIT_MS) : ids.map((id) => readingOf(store, id));
    const line = (x) => ({ ...view(x.ask), sentences: x.sentences });
    // The user sees these cards here, whoever asked: a task the tracker started isn't in this conversation's own list of tasks.
    const open = caller.mine ? (await questions.openCards(caller.mine)).map((q) => ({ id: q.id, question: q.questions[0]?.question ?? "" })) : [];
    // one held on a work item is no card: it has no card id, so none is given
    for (const w of (caller.mine ? questions.heldByAsk().get(caller.mine) : null) ?? []) {
      open.push({ item: `#${w.number}`, itemId: w.itemId, question: w.question || w.title, note: "held on a work item: the user answers it on its card; `answer` and question_withdraw don't work on it" });
    }
    const commit = () => ({
      op: "lines",
      messages: readings.map(({ messageId, state, decided }) => {
        const { opened, joined, unfiled } = readerChoice(state === "done" ? decided : null);
        return {
          id: messageId,
          text: shown(answered.find((m) => m.id === messageId).text),
          reading: state,
          ...(state === "pending" ? { note: "still being read: call lines again before filing it" } : {}),
          ...(state === "done" ? { opened: opened.map(line), joined: joined.map(line), unfiled } : {}),
        };
      }),
      // A side chat also gets the lines that just ended: the finish notes that carry their ids go to the main conversation only.
      asks: caller.projects.flatMap((p) => [
        ...store.openAsks(p, LIST_MAX),
        ...(caller.role === "work" ? store.endedAsks(p, now() - ENDED_SHOWN_MS).slice(0, LIST_MAX) : []),
      ]).map((a) => ({
        ask: a.id,
        project: a.project_slug,
        title: a.title,
        ...(a.state === "open" ? {} : { state: a.state }),
        ...(a.now_text ? { now: a.now_text } : {}),
        conversation: !!a.work_session,
        ...(a.wait_text ? { waiting: a.wait_text, ...(a.wait_until ? { until: new Date(a.wait_until).toISOString() } : {}) } : {}),
        ...(a.needs_text ? { needs: a.needs_text } : {}),
        ...(a.state !== "open" || a.work_session || store.linksOfAsk(a.id).some((l) => l.kind === "run") ? {} : { nothingStarted: true }),
        ...(a.id === caller.mine ? { thisOne: true, ...(open.length ? { openQuestions: open } : {}) } : {}),
      })),
    });
    return { commit };
  }

  async function planStart(o, { caller }) {
    const a = askIn(caller, o.ask);
    // A working conversation starts only the lines it opened or split off itself.
    if (caller.role === "work" && !runs(caller, a) && store.saved(`ask:madeBy:${a.id}`)?.value !== caller.mine) {
      refuse("invalid_input", `${a.id} isn't yours to start`, 409);
    }
    return planned("start", await work.plans.start({ ask: a.id, brief: o.brief, now: o.now }), { sends: true });
  }

  async function planAdd(o, { caller, adds }) {
    const a = askIn(caller, o.ask);
    const side = caller.role === "work";
    if (side && runs(caller, a)) refuse("invalid_input", `${a.id} is this conversation's line: the message is already in this conversation`, 409);
    const alsoNamed = adds.filter((x) => x.ask !== o.ask && x.messages.some((m) => o.messages.includes(m))).map((x) => store.survivor(x.ask)?.id);
    return planned("add", await work.plans.tell({ ...o, ask: a.id, sessionID: caller.sessionID, alsoNamed, side }), { sends: true });
  }

  async function planNow(o, { caller }) {
    const a = ownLine(caller, o.ask);
    return planned("now", await work.plans.now({ ...o, ask: a.id, sessionID: caller.sessionID }));
  }

  /** Every decision is asked with a question card, so `needs` takes none, and nothing beside an open card. */
  async function refuseNeeds(a, what) {
    // (one held on a work item is shown as a card too)
    if ((await questions.openCards(a.id)).length || questions.heldByAsk().has(a.id)) {
      refuse("invalid_input", "An open question card already asks the user about this line. Put every decision on a card; there is nothing to write here", 409);
    }
    if (asksDecision(what)) {
      refuse("invalid_input", "That sentence asks the user for a decision. Ask it with a question card, one question per decision (to approve a page: options such as approve / send notes). `needs` is only for an action outside this conversation", 409);
    }
  }

  /** `wait` and `needs`: the same callers as `now`. */
  const planFact = async (o, { caller }) => {
    const a = ownLine(caller, o.ask);
    if (o.op === "needs") await refuseNeeds(a, o.what);
    return planned(o.op, await work.plans[o.op]({ ...o, ask: a.id, sessionID: caller.sessionID }));
  };

  async function planFinish(o, { caller }) {
    const a = ownLine(caller, o.ask);
    if (caller.role === "main" && a.work_session) refuse("invalid_input", `${a.id} runs in its own conversation, which finishes it: pass the user's message on with add`, 409);
    const copies = await Promise.all((o.messages ?? []).map((id) => work.named(id, caller.sessionID, a.id)));
    return planned("finish", tied(await work.plans.finish({ ...o, ask: a.id, sessionID: caller.sessionID }), copies));
  }

  async function planDrop(o, { caller }) {
    const a = ownLine(caller, o.ask);
    const p = planned("drop", await work.plans.drop({ ...o, ask: a.id, sessionID: caller.sessionID }), { sends: true });
    return { ...p, sendsTo: (result) => (result.passedOn ? result.ask : null) };
  }

  async function planOpen(o, ctx) {
    const { caller } = ctx;
    if (caller.own && !o.project) refuse("invalid_input", "Name the project this ask is for");
    const project = o.project ?? caller.projects[0];
    if (!caller.projects.includes(project)) refuse("invalid_input", `Asks aren't recorded for ${project} from here`);
    const name = title(o.title);
    const nowText = o.now === undefined ? null : checked(o.now, NOW_MAX, "sub-line");
    const found = await messagesFor(o, ctx);
    for (const m of found) refuseRead(m.messageId, name);
    const commit = () => {
      for (const m of found) claim(m, project, name);
      const a = store.create({ project, title: name, nowText, session: work.mainOf(caller.sessionID), openedMessage: found[0].messageId });
      for (const m of found) store.decide(m.messageId, a.id, m.sessionId, "opened");
      if (caller.mine) store.save(`ask:madeBy:${a.id}`, "", caller.mine);
      return { op: "open", ...view(a.id) };
    };
    return { project, commit };
  }

  async function planNone(o, ctx) {
    const found = await messagesFor(o, ctx);
    const part = (m) => {
      const { state, decided } = readingOf(store, m.messageId);
      return state === "done" && partLeft(store, m.messageId, decided);
    };
    for (const m of found) if (!part(m)) refuseRead(m.messageId);
    const commit = () => {
      for (const m of found) {
        if (part(m)) {
          store.save(closedPart(m.messageId), "", true);
          continue;
        }
        claim(m, ctx.caller.projects[0]);
        // "not an ask" never overrides a tie
        if (!store.decisions(m.messageId).length) store.decide(m.messageId, "", m.sessionId, "none");
      }
      return { op: "none" };
    };
    return { commit };
  }

  async function planMerge(o, { caller }) {
    const [from, into] = [askIn(caller, o.ask), askIn(caller, o.into)];
    if (caller.role === "work" && !runs(caller, from) && !runs(caller, into)) refuse("invalid_input", "Neither of those is this conversation's line", 409);
    return planned("merge", await work.plans.merge({ ...o, ask: from.id, into: into.id, sessionID: caller.sessionID }), { sends: true });
  }

  async function planSplit(o, { caller }) {
    const a = ownLine(caller, o.ask);
    const p = planned("split", await work.plans.split({ ...o, ask: a.id, sessionID: caller.sessionID }), { sends: true });
    return {
      ...p,
      commit: () => {
        const out = p.commit();
        if (caller.mine) store.save(`ask:madeBy:${out.ask}`, "", caller.mine);
        return out;
      },
    };
  }

  /**
   * "Take your recommendation on <ask>" (spec §3.2). Delivering an answer can't be undone or be part of the writing transaction, so it is
   * the only operation of its call, and the call is kept only once the answer got through.
   */
  async function planAnswer(o, { caller }) {
    const a = askIn(caller, o.ask);
    const found = await Promise.all([...new Set(o.messages)].map((id) => work.named(id, caller.sessionID)));
    const no = (why) => refuse("invalid_input", `${why}. Ask the user. Nothing changed`, 409);
    const open = a.state === "dropped" ? [] : await questions.openCards(a.id);
    const held = questions.heldByAsk().get(a.id)?.length ?? 0;
    if (held && !open.length) no(`${a.id}'s question is held on a work item, which only the user's answer on its card settles`);
    if (open.length + held !== 1) no(open.length ? `${a.id} has ${open.length + held} open questions` : `${a.id} has no open question`);
    const [card] = open;
    // a message written before the question was asked can't be an answer to it
    for (const m of found) if (m.at < card.askedAt) no(`${m.messageId} was written before that question was asked`);
    const settle = async () => {
      const sent = await answerRecommended(card.id, found[0].messageId);
      if (!sent.ok) no(sent.error.replace(/\.$/, ""));
      return { op: "answer", ...view(a.id), answered: sent.question.answer };
    };
    // tied like any message acted on, so it isn't brought up as unfiled
    const commit = (result) => {
      for (const m of found) store.decide(m.messageId, a.id, m.sessionId, "added");
      return result;
    };
    return { project: a.project_slug, settle, commit };
  }

  // Every operation: its fields, the ones it needs, who may call it, and its plan.
  const OPS = {
    lines: { fields: { messages: {} }, required: [], who: BOTH, plan: planLines },
    start: { fields: { ask, brief: str(20000), now: str(500) }, required: ["ask", "brief"], who: BOTH, plan: planStart },
    add: { fields: { ask, messages, context: str(4000), now: str(500) }, required: ["ask", "messages"], who: BOTH, plan: planAdd },
    now: { fields: { ask, now: str(500), title: str(500) }, required: ["ask", "now"], who: BOTH, plan: planNow },
    wait: { fields: { ask, what: str(500), until: str(40) }, required: ["ask", "what"], who: BOTH, plan: planFact },
    needs: { fields: { ask, what: str(500) }, required: ["ask", "what"], who: BOTH, plan: planFact },
    finish: { fields: { ask, result: str(1000), link: str(500), messages }, required: ["ask", "result"], who: BOTH, plan: planFinish },
    drop: { fields: { ask, reason: str(500), messages }, required: ["ask", "reason"], who: BOTH, plan: planDrop },
    open: { fields: { title: str(500), project: str(63), now: str(500), messages }, required: ["title"], who: BOTH, plan: planOpen },
    none: { fields: { messages }, required: [], who: MAIN, plan: planNone },
    answer: { fields: { ask, messages }, required: ["ask", "messages"], who: MAIN, plan: planAnswer },
    merge: { fields: { ask, into: ask, messages }, required: ["ask", "into", "messages"], who: BOTH, plan: planMerge },
    split: { fields: { ask, title: str(500), messages, words: str(2000) }, required: ["ask", "title", "messages"], who: BOTH, plan: planSplit },
  };
  const validOps = new Ajv({ allErrors: false }).compile({
    type: "array",
    minItems: 1,
    maxItems: 20,
    items: {
      anyOf: Object.entries(OPS).map(([name, { fields, required }]) => ({
        type: "object", additionalProperties: false, required: ["op", ...required], properties: { op: { const: name }, ...fields },
      })),
    },
  });
  const needs = Object.entries(OPS).filter(([, o]) => o.required.length).map(([name, o]) => `${name} needs ${o.required.join(", ")}`).join("; ");

  /** The user's messages this reply answers, oldest first. A card's answer already belongs to the card's ask. */
  async function answeredBy(sessionID, messageID) {
    const records = await timeline(sessionID, { maxPages: TIMELINE_PAGES });
    const at = records.findIndex((r) => r.id === messageID);
    if (at < 0) refuse("unavailable", "Couldn't read this reply's messages. Try again", 503);
    const carded = (id) => store.decisions(id).includes("card") && !store.messagesOf("").some((m) => m.message_id === id);
    return replyInputs(records.slice(0, at + 1))
      .filter((r) => r?.type === "user" && userStarted(r.id, sessionID) && !carded(r.id))
      .sort((x, y) => x.time.created - y.time.created)
      .map((r) => ({ id: r.id, text: splitAttachedFiles(String(r.text ?? "")).text }));
  }

  async function apply(input) {
    requireObject(input, ["sessionID", "messageID", "callID", "directory", "ops"], ["sessionID", "messageID", "callID", "ops"]);
    const { sessionID, messageID, callID, ops } = input;
    for (const v of [sessionID, messageID, callID]) requireString(v, 200);
    if (!validOps(ops)) refuse("invalid_input", `Those operations aren't valid: ${needs}; messages is a list of ids`);
    const key = `ask:line:${sessionID}:${messageID}:${callID}`;
    const hash = createHash("sha256").update(canonical(ops)).digest("hex");
    const replayOf = (prior) => {
      if (prior.hash !== hash) refuse("idempotency_conflict", "This call's operations changed", 409);
      return prior.value;
    };
    const prior = store.saved(key);
    await verifyRequestCall(listMessages, "ask_line", input, { replay: !!prior });
    if (prior) return replayOf(prior);

    const caller = await callerOf(sessionID);
    if (!caller) refuse("not_enrolled", "Asks aren't recorded in this conversation", 403);
    const other = ops.find((o) => !OPS[o.op].who.includes(caller.role));
    if (other) refuse("invalid_input", `Only the main conversation can use ${other.op}: this one runs one line of the list`, 409);
    if (ops.length > 1 && ops.some((o) => o.op === "answer")) refuse("invalid_input", "answer can't be undone, so it must be the only operation of its call. Nothing changed", 409);
    let answered;
    const ctx = { caller, adds: ops.filter((o) => o.op === "add"), answered: () => (answered ??= answeredBy(sessionID, messageID)) };
    const plans = [];
    for (const o of ops) plans.push(await OPS[o.op].plan(o, ctx));

    const settled = await plans[0].settle?.();
    const written = store.tx(() => {
      const again = store.saved(key); // a second copy of this call may have run while this one was reading
      if (again) return { value: replayOf(again), replayed: true };
      const value = { v: 1, ok: true, results: plans.map((p) => p.commit(settled)) };
      store.save(key, hash, value);
      return { value };
    });
    if (written.replayed) return written.value;
    for (const project of new Set(plans.map((p) => p.project).filter(Boolean))) publish({ kind: "asks.changed", payload: { project } });
    // Sends what was queued; each operation that reaches a conversation says whether it went out.
    const results = [];
    for (const [i, result] of written.value.results.entries()) {
      const to = plans[i].sendsTo?.(result);
      results.push(to ? { ...result, ...(await work.sent(to)) } : result);
    }
    if (ops.some((o) => o.op === "finish")) await work.pump(); // the result's sentence goes to the main conversation
    return { ...written.value, results };
  }

  return { apply, roleOf, offeredTo, launchRefusal, noteFor };
}

/** POST /api/asks/line: the `ask_line` tool's one call. Behind the box's auth gate (index.mjs). */
export function createLineRoute({ tool, readJsonBody, respondJson, warn = console.warn }) {
  return async (req, res, url) => {
    if (url.pathname !== "/api/asks/line") return false;
    if (req.method !== "POST") {
      respondJson(res, 405, { error: "method not allowed" });
      return true;
    }
    try {
      respondJson(res, 200, await tool.apply(await readJsonBody(req)));
    } catch (e) {
      // class-2 (BET-1460): `ask_line` is a model-only tool, not a UI read; its error text goes back to the model.
      respondJson(res, e instanceof RequestError ? e.status : 503, { v: 1, ok: false, code: e.code ?? "unavailable", error: String(e?.message ?? e) });
      if (!(e instanceof RequestError)) warn("[asks] the ask_line call failed:", e?.message ?? e);
    }
    return true;
  };
}
