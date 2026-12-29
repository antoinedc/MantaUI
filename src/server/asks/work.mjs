// Working conversations (spec 2026-12-26-asks §3, 2026-12-27-asks-part-2-build §2-4): an ask runs in its own ordinary chat. Every change
// that has to reach a conversation is written, in the same transaction, to one saved outbox in `request_mutation`; `pump` delivers it and
// the sweep retries. Ids (the conversation's and every message's) are saved before anything is sent, so a repeat finds what arrived.
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { mintPromptId } from "../commandOrigins.mjs";
import { refuse } from "../requests/errors.mjs";
import { CARD_POST_OPTIONS } from "../topics/outcome.mjs";
import { createAskStore } from "./store.mjs";
import { NOW_MAX, TITLE_MAX, isExplained, textProblem } from "./text.mjs";

/** The mark on a working conversation's session metadata. It is not the box's "internal" mark: the conversation may notify. */
export const WORK_STAMP = "mantaAsk";
const OUTBOX = "ask:outbox";
const PICK_AFTER_MS = 2 * 60 * 60 * 1000; // without movement, and between the two tries: the safety net
const GIVE_UP_MS = 15 * 60 * 1000; // after the last try, for its reply to say something
const PICKS_MAX = 2;
const LEAD_APART_MS = 2 * 60 * 60 * 1000; // between two pick-up messages to one main conversation: a long one is costly to wake
const READING_MS = 2 * 60 * 60 * 1000; // as in lineTool.mjs: a reading pending for longer is stuck
const PICK_DO = "continue it; `finish` it if it is done the way its project delivers, as the project's own instructions say (merged, where merging is the delivery; live, where it must be live), even if the user may still want to try it; say what it waits for with ask_line `wait`; say the one thing only the user can do with `needs` (a decision of theirs goes on a question card); or `drop` it if it was cancelled.";
// The synthetic that carries a pick-up into a main conversation: no transcript mapper draws it (opencodeV2.mjs).
const PICK_UP = { source: "manta", manta: { kind: "pick-up" } };
const UNTIL = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const FINISHES_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;
const BACKOFF_MS = 30_000;
const BACKOFF_CAP_MS = 8 * 60_000;
const RUN_LIVE = new Set(["queued", "running"]);
/** What takes a finished or dropped line up again. */
const REOPEN = Object.freeze({ state: "open", result: null, link: null, reason: null, ended_at: null });

/** The ask a conversation is the working one of (through handoffs and merges), or null. */
export function askOfSession(store, thread, sessionID) {
  for (const sid of thread(sessionID).parts.map((p) => p.sessionId).reverse()) {
    const rows = store.asksByWorkSession(sid);
    const row = rows.find((a) => !a.merged_into) ?? rows[0];
    if (row) return store.survivor(row.id);
  }
  return null;
}

/** Where the checker keeps its last check of a line (checker/queue.mjs). `card`: it sent the line back for a missing question card. */
export const checkKey = (askId) => `ask:check:${askId}`;

const clearedKey = (sid) => `ask:cleared:${sid}`;

/**
 * The line whose side chat this conversation is, or null: its working conversation, or a chat made by clearing that one (again, or
 * handed off since). A cleared chat doesn't run the line (`askOfSession`); it is only never a project's chat.
 */
export function sideChatOf(store, thread, sessionID) {
  const line = askOfSession(store, thread, sessionID);
  if (line) return line;
  for (const { sessionId } of thread(sessionID).parts.toReversed()) {
    const id = store.saved(clearedKey(sessionId))?.value;
    if (id) return store.survivor(id);
  }
  return null;
}

/** `/clear` replaced `from` with `to`, which nothing else links: a side chat's replacement is remembered as one. */
export function noteCleared(store, thread, from, to) {
  const line = sideChatOf(store, thread, from);
  if (line) store.save(clearedKey(to), "", line.id);
}

/** Where a message's reading stands, shaped like the reader's `settled`: `state` `none` when there is no reading. */
export function readingOf(store, messageId) {
  const row = store.reading(messageId);
  return { messageId, state: row?.state ?? "none", decided: JSON.parse(row?.decided ?? "null") };
}

/** What the reader did with a message: the one place that knows the shape of a done reading's `decided`. */
export function readerChoice(decided) {
  const { opened = [], joined = [], unfiled = [] } = decided ?? {};
  return { opened, joined, unfiled };
}

/** Where it is kept that the parts the reader left of a message were closed. */
export const closedPart = (messageId) => `ask:closedPart:${messageId}`;

/**
 * Did the reader leave a part of this message that nobody has taken or closed? Taken: the message is on a line the reader didn't put it
 * on. `counts`: which of the left parts matter to the caller.
 */
export function partLeft(store, messageId, decided, counts = () => true) {
  const { opened, joined, unfiled } = readerChoice(decided);
  const stands = (id) => store.survivor(id)?.id;
  const readers = new Set([...opened, ...joined].map((x) => stands(x.ask)));
  return unfiled.some(counts) && !store.saved(closedPart(messageId)) && store.tiedTo(messageId).every((id) => readers.has(stands(id)));
}

const notCopied = (names) => `\n\n[Not copied, ask the user for it again: ${names.join(", ")}]`;

/** A queued message as it can be sent now. A file removed since it was queued (uploads are cleared after a while) is asked for again: OpenCode refuses a message naming it. */
async function sendable({ text, attachments = [] }) {
  const kept = [];
  const gone = [];
  for (const a of attachments) {
    try {
      await stat(a.remotePath);
      kept.push(a);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      gone.push(a.filename ?? "unnamed");
    }
  }
  return { text: gone.length ? `${text}${notCopied(gone)}` : text, ...(kept.length ? { attachments: kept } : {}) };
}

const quoted = (text) => text.split("\n").map((l) => `> ${l}`).join("\n");

export function createAskWork({
  handle, lineEnabled, lineProjects, thread, userStarted, commandOf, readMessage, readMessageStrict, listInbox, readSession, createSession,
  send, postSynthetic, noteBody, isRunning, inBackground = async () => false, runs, repointSessions, card, publish, inProject, projectFolder, held = () => new Map(), now = Date.now, warn = console.warn,
}) {
  const store = createAskStore({ handle, now });
  const changed = (project) => publish({ kind: "asks.changed", payload: { project } });
  const parts = (sid) => thread(sid).parts.map((p) => p.sessionId);
  const live = (sid) => thread(sid).liveSessionId;
  const value = (key) => store.saved(key)?.value;
  const keep = (key, v) => store.save(key, "", v);

  /** `id` and every ask merged into it, however many merges ago: their records are read through it. */
  const family = (id) => [id, ...store.mergedInto(id).flatMap((a) => family(a.id))];
  const linksOf = (id) => family(id).flatMap((x) => store.linksOfAsk(x));
  const tiesOf = (id) => family(id).flatMap((x) => store.messagesOf(x)).filter((m) => m.how === "opened" || m.how === "added");
  const told = (id, messageId) => family(id).some((x) => value(`ask:told:${x}:${messageId}`));
  const markTold = (id, messageId) => keep(`ask:told:${id}:${messageId}`, now());

  async function need(askId) {
    const a = store.survivor(askId);
    if (!a || !(await lineEnabled(a.project_slug))) refuse("not_found", `There is no ask ${askId} here`, 404);
    return a;
  }
  const stillOpen = (a) => {
    if (a.state !== "open") refuse("invalid_input", `${a.id} is already ${a.state}`, 409);
  };
  const checked = (text, max, what) => {
    const problem = textProblem(text, max);
    if (problem) refuse("invalid_input", `That ${what} was refused: ${problem}`);
    return text.trim();
  };

  /** The main conversation behind `sid`: itself, or the one its own ask was opened from. */
  function mainOf(sid) {
    const own = askOfSession(store, thread, sid);
    return own && own.home_session !== sid ? mainOf(own.home_session) : sid;
  }

  /** A user message as it was written: its words, its files and where it is. Throws when it can't be read. */
  async function copyOf(messageId, sessionId, { verify = false } = {}) {
    for (const sid of parts(sessionId).reverse()) {
      const m = await readMessage(sid, messageId);
      if (!m) continue;
      if (verify && !userStarted(messageId, sid)) refuse("invalid_input", `${messageId} isn't a message the user wrote`);
      const command = commandOf(messageId);
      const text = command ? `/${command.name} ${command.arguments}`.trim() : m.parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
      const attachments = [];
      const lost = [];
      for (const f of m.parts.filter((p) => p.type === "file")) {
        if (f.url?.startsWith("file://")) attachments.push({ remotePath: f.url.slice(7), mime: f.mime, filename: f.filename });
        else lost.push(f.filename ?? "unnamed");
      }
      const note = lost.length ? notCopied(lost) : "";
      return { messageId, sessionId: sid, at: m.info.time?.created ?? 0, text: `${text}${note}`, attachments };
    }
    refuse("unavailable", `Couldn't read the user's message ${messageId}. Try again`, 503);
  }
  /** A named message of the calling conversation (or one already tied to the ask), checked to be the user's. */
  const named = (messageId, sessionID, askId) =>
    copyOf(messageId, (askId && tiesOf(askId).find((t) => t.message_id === messageId)?.session_id) || sessionID, { verify: true });

  // ---- the outbox ----

  const outbox = () => value(OUTBOX) ?? [];
  const enqueue = (entries) => keep(OUTBOX, [...outbox(), ...entries.map((e) => ({ attempts: 0, ...e }))]);
  const write = (id, fields) => keep(OUTBOX, outbox().map((e) => (e.id === id ? { ...e, ...fields } : e)));
  const patch = (id, fields) => handle.tx(() => write(id, fields));
  const drop = (id) => handle.tx(() => keep(OUTBOX, outbox().filter((e) => e.id !== id)));
  // Words of Manta's or the box's are marked, so no screen shows them as something the user wrote; a user's copied message says where from.
  const prompt = (ask, text, extra = {}) => ({ kind: "prompt", ask, id: mintPromptId(), text, metadata: { askManta: { ask } }, ...extra });
  const copy = (ask, m) => prompt(ask, m.text, {
    ...(m.attachments.length ? { attachments: m.attachments } : {}),
    metadata: { askFrom: { sessionId: m.sessionId, messageId: m.messageId } },
  });
  /** For a main conversation (a finish, a note, lines to pick up). The rest of the outbox goes to the ask's own. */
  const isPost = (e) => e.kind === "finish" || e.kind === "note" || e.kind === "lead";
  const laneOf = (e) => (e.kind === "finish" ? `post:${e.ask}` : e.kind === "note" || e.kind === "lead" ? `${e.kind}:${e.session}` : e.to ? `to:${e.ask}` : store.survivor(e.ask).id);

  /** Is `id` already in the conversation, delivered or waiting? For a repeat only. Throws when that can't be told. */
  async function arrived(sessionId, id) {
    for (const sid of parts(sessionId)) {
      if ((await listInbox(sid)).some((i) => i?.id === id)) return true;
      const { state } = await readMessageStrict(sid, id);
      if (state === "found") return true;
      if (state !== "missing") throw new Error("couldn't check whether this already arrived");
    }
    return false;
  }

  /** "wait": not the time yet, nothing failed. */
  async function deliver(e) {
    if (e.kind === "create") {
      const { state } = await readSession(e.session);
      if (state === "found") return;
      if (state !== "missing") throw new Error("couldn't check whether the conversation exists");
      await createSession({ id: e.session, directory: e.directory, title: e.title, ...(e.model ? { model: e.model } : {}), metadata: { [WORK_STAMP]: e.ask } });
      return;
    }
    if (e.kind === "runs") {
      const to = store.survivor(e.ask).work_session;
      for (const from of parts(e.from)) await repointSessions({ fromSessionId: from, toSessionId: live(to), child: false });
      return;
    }
    if (e.kind === "prompt" || e.kind === "lead") {
      const target = live(e.kind === "lead" ? e.session : e.to ?? store.survivor(e.ask).work_session); // `to`: the main conversation, for a line without one
      if (e.kind === "lead" && (await isRunning(target))) return "wait";
      if (e.tried && (await arrived(target, e.id))) return;
      patch(e.id, { tried: true });
      // A main conversation gets it as it gets a task's result: it starts a reply, and no app shows it as the user's words.
      if (e.kind === "lead") return void (await postSynthetic(target, { id: e.id, text: e.text, description: "Open lines", metadata: e.metadata, delivery: "queue", resume: true }));
      await send({ sessionId: target, messageID: e.id, ...(await sendable(e)), delivery: "steer", ...(e.metadata ? { metadata: e.metadata } : {}) });
      return;
    }
    const target = live(e.session);
    if (await isRunning(target)) return "wait"; // posted into a running turn with no next step, it would start a second reply
    if (e.tried && (await arrived(target, e.id))) return;
    patch(e.id, { tried: true });
    try {
      await postSynthetic(target, e.kind === "note" ? await noteBody(e.id, target) : {
        id: e.id,
        text: `"${e.title}" is finished: ${e.text} The user already sees this sentence and the notification is already decided: don't repeat it or notify. (ask ${e.ask})`,
        description: e.text,
        metadata: { source: "manta", askDone: { ask: e.ask, title: e.title } },
        ...CARD_POST_OPTIONS,
      });
    } catch (err) {
      if (err?.status !== 404) throw err;
      warn(`[asks] the ${e.kind === "note" ? "note" : "result"} of ${e.ask} was not posted: its conversation is gone`);
    }
  }

  async function deliverAll() {
    const blocked = new Set(); // what follows a waiting entry of the same conversation waits too: order holds
    for (const e of outbox()) {
      const lane = laneOf(e);
      if (blocked.has(lane)) continue;
      if (e.nextAt > now()) {
        blocked.add(lane);
        continue;
      }
      try {
        if ((await deliver(e)) === "wait") blocked.add(lane);
        else drop(e.id);
      } catch (err) {
        blocked.add(lane);
        const attempts = e.attempts + 1;
        const problem = String(err?.message ?? err);
        patch(e.id, { attempts, problem, nextAt: now() + Math.min(BACKOFF_CAP_MS, BACKOFF_MS * 2 ** (attempts - 1)) });
        warn(`[asks] couldn't deliver (${e.kind}, ${e.ask}), will try again: ${problem}`);
      }
    }
  }
  let chain = Promise.resolve();
  const pump = () => (chain = chain.catch(() => {}).then(deliverAll));

  /** Sends what is due, then says whether everything for this ask's conversation went out. */
  async function sent(askId) {
    await pump();
    const left = outbox().find((e) => !isPost(e) && store.survivor(e.ask).id === askId);
    return { delivered: !left, ...(left?.problem ? { problem: left.problem } : {}) };
  }

  // ---- the operations ----

  // Each operation is planned (reads and checks) and returns `commit`, which writes inside the caller's transaction and checks again what
  // could have changed meanwhile. So one tool call of several operations is applied as a whole or not at all (lineTool.mjs).

  /** Opens the ask's working conversation with the brief and the user's messages word for word. */
  async function planStart({ ask: askId, brief, now: line }) {
    const a = await need(askId);
    const refuseSecond = (x) => {
      if (x.work_session) refuse("invalid_input", `${x.id} already has its conversation: use add`, 409);
    };
    refuseSecond(a); // a finished or dropped line without a conversation is taken up again
    if (typeof brief !== "string" || !brief.trim()) refuse("invalid_input", "start needs a brief");
    const nowText = line === undefined ? null : checked(line, NOW_MAX, "sub-line");
    const main = mainOf(a.home_session);
    const parent = await readSession(live(main));
    let directory = parent.state === "found" ? parent.session?.directory : null;
    if (!directory) refuse("unavailable", "Couldn't read the main conversation's folder. Try again", 503);
    // A line started from Manta's own chat: the new conversation works in the project's folder, which is also what limits it to the project.
    if (!(await inProject(live(main), a.project_slug))) {
      directory = await projectFolder(a.project_slug);
      if (!directory) refuse("unavailable", "That project has no folder on this box, so nothing was started.", 409);
    }
    const model = parent.session.model;
    const ties = new Map(tiesOf(a.id).map((t) => [t.message_id, t.session_id]));
    for (const id of family(a.id).map((x) => store.ask(x).opened_message)) if (id && !ties.has(id)) ties.set(id, a.home_session);
    const messages = (await Promise.all([...ties].map(([id, sid]) => copyOf(id, sid)))).sort((x, y) => x.at - y.at);

    const session = `ses_${randomUUID().replaceAll("-", "")}`;
    const commit = () => {
      const fresh = store.survivor(a.id);
      refuseSecond(fresh);
      store.mark(a.id, { work_session: session });
      store.resetPicks(a.id); // work has started on it
      const reopen = fresh.state === "open" ? {} : REOPEN;
      if (nowText || fresh.state !== "open") store.update(a.id, { ...reopen, ...(nowText ? { now_text: nowText } : {}) });
      keep(`ask:brief:${a.id}`, brief.trim());
      for (const m of messages) markTold(a.id, m.messageId);
      enqueue([
        { kind: "create", ask: a.id, id: randomUUID(), session, directory, title: a.title, ...(model ? { model: { providerID: model.providerID, modelID: model.id, ...(model.variant ? { variant: model.variant } : {}) } } : {}) },
        prompt(a.id, `From Manta. This conversation is for one thing the user asked for: "${a.title}" (${a.id}). The user's own messages about it follow, word for word.\n\n${brief.trim()}`),
        ...messages.map((m) => copy(a.id, m)),
      ]);
      return { ask: a.id, sessionId: session };
    };
    return { project: a.project_slug, commit };
  }

  /** A message passed to another ask than the reader chose moves there: the joins nobody confirmed are undone, and the move recorded. */
  function moveFromReader(to, messageId, by, alsoNamed) {
    const { opened, joined } = readerChoice(readingOf(store, messageId).decided);
    const stands = (x) => store.survivor(x.ask)?.id;
    if ([...opened, ...joined].some((x) => stands(x) === to)) return;
    for (const from of new Set(joined.map(stands))) {
      if (!from || alsoNamed.includes(from) || told(from, messageId) || !tiesOf(from).some((t) => t.message_id === messageId)) continue;
      for (const x of family(from)) store.untie(messageId, x);
      store.event(from, "moved", { to, by, messages: [messageId], readings: [messageId] });
    }
  }

  /** What tells the main conversation that a message written in a side chat is about a line it handles itself. */
  function forMain(ask, sessionID, context) {
    const from = askOfSession(store, thread, sessionID).title;
    const head = `From Manta. The user wrote this in "${from}" about "${ask.title}" (${ask.id}), which has no conversation of its own. It is yours to act on, even where a note from the box says it is handled there. Their words follow, word for word.`;
    return prompt(ask.id, context ? `${head}\n\nFrom Manta, not the user's words: ${context}` : head);
  }

  /**
   * Passes the user's own messages to the ask's working conversation, each once per ask. `context` is Manta's, and marked so.
   * `side`: a side chat passes on what the user wrote in it; a line without a conversation then gets it in the main one.
   * `alsoNamed`: the other asks the same call passes these messages to. A new message takes a finished or dropped line up again.
   */
  async function planTell({ ask: askId, messages, context, now: line, sessionID, alsoNamed = [], side = false }) {
    const a = await need(askId);
    if (!a.work_session && !side) refuse("invalid_input", `${a.id} has no conversation yet: use start`, 409);
    if (!messages?.length) refuse("invalid_input", "Name the user's messages to pass on");
    const nowText = line === undefined ? null : checked(line, NOW_MAX, "sub-line");
    const copies = await Promise.all(messages.map((id) => named(id, sessionID, side ? undefined : a.id)));
    const commit = () => {
      const fresh = copies.filter((m) => !told(a.id, m.messageId));
      for (const m of fresh) {
        moveFromReader(a.id, m.messageId, sessionID, alsoNamed);
        markTold(a.id, m.messageId);
        store.decide(m.messageId, a.id, m.sessionId, "added");
      }
      const reopen = fresh.length && store.ask(a.id).state !== "open" ? REOPEN : {};
      if (nowText || fresh.length) store.update(a.id, { ...reopen, ...(nowText ? { now_text: nowText } : {}) });
      // read here: the line may have been started since this was planned
      const { work_session: theirs, home_session: home } = store.survivor(a.id);
      if (fresh.length && theirs) enqueue([...(context?.trim() ? [prompt(a.id, `From Manta, not the user's words: ${context.trim()}`)] : []), ...fresh.map((m) => copy(a.id, m))]);
      else if (fresh.length) {
        const to = mainOf(home);
        enqueue([forMain(a, sessionID, context?.trim()), ...fresh.map((m) => copy(a.id, m))].map((e) => ({ ...e, to })));
      }
      return {
        ask: a.id, sent: fresh.map((m) => m.messageId), already: copies.filter((m) => !fresh.includes(m)).map((m) => m.messageId),
        ...(side ? { passedTo: theirs ? "the line's own conversation" : "the main conversation" } : {}),
      };
    };
    return { project: a.project_slug, commit };
  }

  /**
   * What is true of the line now: the sub-line, what it waits for, or what only the user can do. It takes an ended line up again from
   * the line's own conversation, or when it has none.
   */
  async function planSay(askId, sessionID, fields, name = null) {
    const a = await need(askId);
    const own = !!a.work_session && parts(sessionID).includes(a.work_session);
    const commit = () => {
      const fresh = store.survivor(a.id);
      if (!own && fresh.work_session) stillOpen(fresh);
      store.update(fresh.id, { ...(fresh.state === "open" ? {} : REOPEN), ...fields, ...(name ? { title: name } : {}) });
      if (name && name !== fresh.title) store.event(fresh.id, "retitled", { from: fresh.title, to: name, by: sessionID });
      return { ask: fresh.id };
    };
    return { project: a.project_slug, commit };
  }

  /** The sub-line, and the title when the goal itself changed. */
  const planNow = async ({ ask: askId, now: line, title, sessionID }) =>
    planSay(askId, sessionID, { now_text: checked(line, NOW_MAX, "sub-line") }, title === undefined ? null : checked(title, TITLE_MAX, "title"));

  /** A date without a time means that day: noon UTC is the same day nearly everywhere. */
  function timeOf(until) {
    const day = UNTIL.exec(until)?.[1];
    const at = day ? Date.parse(until === day ? `${day}T12:00:00Z` : until) : NaN;
    if (!Number.isFinite(at) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) {
      refuse("invalid_input", "until must be a date (2027-01-31) or a date and time (2027-01-31T09:00)");
    }
    if (at < now() + 60 * 60 * 1000) refuse("invalid_input", "until must be at least one hour from now");
    return at;
  }

  const planWait = async ({ ask: askId, what, until, sessionID }) =>
    planSay(askId, sessionID, {
      wait_text: checked(what, NOW_MAX, "reason"), wait_until: until === undefined ? null : timeOf(until), wait_at: now(), needs_text: null,
    });

  const planNeeds = async ({ ask: askId, what, sessionID }) =>
    planSay(askId, sessionID, { needs_text: checked(what, NOW_MAX, "action"), wait_text: null, wait_until: null, wait_at: null });

  /**
   * Drops the ask. From another conversation than its working one, the wish is delivered there instead, with the user's messages: that one
   * stops its tasks and drops it.
   */
  async function planDrop({ ask: askId, reason, messages = [], sessionID }) {
    const a = await need(askId);
    const passOn = !!a.work_session && !parts(sessionID).includes(a.work_session);
    const copies = await Promise.all(messages.map((id) => named(id, sessionID, a.id)));
    const commit = () => {
      const fresh = store.survivor(a.id);
      stillOpen(fresh);
      if (passOn) {
        if (fresh.work_session !== a.work_session) refuse("conflict", "That ask just changed. Try again", 409);
        const untold = copies.filter((m) => !told(a.id, m.messageId));
        for (const m of untold) markTold(a.id, m.messageId);
        enqueue([
          prompt(a.id, `From Manta. The user wants this dropped: ${reason}. Stop the tasks you started for it, then drop it with ask_line.`),
          ...untold.map((m) => copy(a.id, m)),
        ]);
      } else store.update(a.id, { state: "dropped", reason, ended_at: now() });
      for (const m of copies) store.decide(m.messageId, a.id, m.sessionId, "added");
      return { ask: a.id, ...(passOn ? { passedOn: true } : {}) };
    };
    return { project: a.project_slug, commit };
  }

  /** Ends the ask. Only a finish by its working conversation is posted to the main one: what Manta does itself, its reply says. */
  async function planFinish({ ask: askId, result, link, sessionID }) {
    const a = await need(askId);
    const text = checked(result, NOW_MAX, "result");
    const caller = parts(sessionID);
    const own = !!a.work_session && caller.includes(a.work_session);
    if (!own && askOfSession(store, thread, sessionID)) refuse("invalid_input", `${a.id} is handled in another conversation`, 409);
    const jobs = new Map((await runs()).map((j) => [j.id, j]));
    const commit = () => {
      stillOpen(store.ask(a.id));
      const running = linksOf(a.id).map((l) => (l.kind === "run" ? jobs.get(l.ref) : null)).find((j) => j && RUN_LIVE.has(j.status) && !j.tracker);
      if (running) refuse("invalid_input", `${a.id} isn't finished: "${running.name ?? running.id}" (${running.id}) is still ${running.status}`, 409);
      store.update(a.id, { state: "done", result: text, link: link ?? null, ended_at: now() });
      const done = { ask: a.id, state: "done", posted: own };
      if (!own) return done;
      const post = { kind: "finish", ask: a.id, id: mintPromptId(), title: a.title, text, session: mainOf(a.home_session) };
      keep(`ask:finish:${a.id}`, { messageId: post.id, session: post.session, title: post.title, text, at: now() });
      enqueue([post]);
      return done;
    };
    return { project: a.project_slug, commit };
  }

  /** The finish sentences of a project, so the screen can draw one before its note is in the transcript. */
  async function finishes(project) {
    if (!(await lineEnabled(project))) return [];
    return store.endedAsks(project, now() - FINISHES_SHOWN_MS).flatMap((a) => {
      const f = a.state === "done" && value(`ask:finish:${a.id}`);
      return f ? [{ ask: a.id, title: f.title, text: f.text, messageId: f.messageId, sessionId: live(f.session), at: f.at }] : [];
    });
  }

  /** `askId` was the same wish as `into`: everything of its is read through `into` from now on. */
  async function planMerge({ ask: askId, into, messages, sessionID }) {
    const [from, to] = [await need(askId), await need(into)];
    if (from.id === to.id) refuse("invalid_input", "Those are already one ask", 409);
    if (from.project_slug !== to.project_slug) refuse("invalid_input", "Those asks belong to different projects");
    stillOpen(to);
    if (!messages?.length) refuse("invalid_input", "Name the user's message that asks for this");
    await Promise.all(messages.map((id) => named(id, sessionID)));
    // Where both have a conversation, what was written inside the merged one goes along.
    const written = (a) => (to.work_session ? family(a.id).flatMap((x) => store.messagesOf(x)).filter((m) => m.how === "inside") : []);
    const ownCopies = async (a) => {
      const ties = new Map([...tiesOf(a.id), ...written(a)].map((t) => [t.message_id, t.session_id]));
      return (await Promise.all([...ties].map(([id, sid]) => copyOf(id, sid)))).sort((x, y) => x.at - y.at);
    };
    // Taken over: the survivor's messages are what the conversation hasn't seen. Both had one: the other's go to the survivor's.
    const theirs = from.work_session ? await ownCopies(to.work_session ? from : to) : [];

    const commit = () => {
      const a = store.ask(from.id);
      const b = store.ask(to.id);
      if (a.merged_into || b.merged_into || a.work_session !== from.work_session || b.work_session !== to.work_session) {
        refuse("conflict", "Those asks just changed. Try again", 409);
      }
      const readings = [...new Set(tiesOf(a.id).map((t) => t.message_id))].filter((id) => store.reading(id));
      if (a.work_session && !b.work_session) {
        store.mark(a.id, { merged_into: b.id, work_session: null });
        store.mark(b.id, { work_session: a.work_session });
        for (const m of theirs) markTold(b.id, m.messageId);
        enqueue([prompt(b.id, `From Manta. "${a.title}" is now part of "${b.title}" (${b.id}). The user's messages about that follow, word for word.`), ...theirs.map((m) => copy(b.id, m))]);
      } else {
        store.mark(a.id, { merged_into: b.id });
        if (a.work_session) {
          const brief = value(`ask:brief:${a.id}`);
          const stood = a.result ?? a.now_text ?? (a.state === "open" ? "no update" : a.state);
          const files = theirs.flatMap((m) => m.attachments);
          for (const m of theirs) markTold(b.id, m.messageId);
          enqueue([
            { kind: "runs", ask: b.id, id: randomUUID(), from: a.work_session },
            prompt(b.id, [
              `From Manta. "${a.title}" and "${b.title}" are the same thing: it is handled here now, as "${b.title}" (${b.id}). The tasks started for it report here.`,
              ...(brief ? [`Its brief:\n${brief}`] : []),
              `The user's messages there, word for word:\n${theirs.map((m) => quoted(m.text)).join("\n\n")}`,
              `Where it stood: ${stood}`,
            ].join("\n\n"), files.length ? { attachments: files } : {}),
          ]);
        }
      }
      store.update(b.id, {});
      store.event(a.id, "merged", { into: b.id, by: sessionID, messages, readings });
      return { ask: to.id, merged: from.id };
    };
    return { project: to.project_slug, commit };
  }

  /** Opens a line of its own at messages of `askId`. `words`: only that part of one message left. Runs already started stay. */
  async function planSplit({ ask: askId, title, messages, words, sessionID }) {
    const a = await need(askId);
    const name = checked(title, TITLE_MAX, "title");
    if (!messages?.length) refuse("invalid_input", "Name the user's messages the new line is about");
    if (words !== undefined && messages.length !== 1) refuse("invalid_input", "words is for one message");
    const copies = await Promise.all(messages.map((id) => named(id, sessionID, a.id)));
    if (words !== undefined && !copies[0].text.includes(words)) refuse("invalid_input", "Those words aren't in that message");
    const commit = () => {
      const next = store.create({ project: a.project_slug, title: name, session: a.home_session, opening: words ?? null, openedMessage: copies[0].messageId });
      for (const m of copies) {
        if (words === undefined) {
          for (const x of family(a.id)) {
            store.untie(m.messageId, x);
            if (store.ask(x).opened_message === m.messageId) store.mark(x, { opened_message: null, opening: null });
          }
        }
        store.decide(m.messageId, next.id, m.sessionId, "opened");
      }
      const readings = messages.filter((id) => store.reading(id));
      store.event(a.id, "split", { to: next.id, by: sessionID, messages, readings });
      store.event(next.id, "split", { from: a.id, by: sessionID, messages, readings });
      if (a.work_session) {
        const left = words === undefined ? copies.map((m) => quoted(m.text)).join("\n\n") : quoted(words);
        enqueue([prompt(a.id, `From Manta. Part of this now has its own line, "${name}": leave that part to it.\n\nWhat left:\n${left}`)]);
      }
      return { ask: next.id, from: a.id };
    };
    return { project: a.project_slug, conversation: a.id, commit };
  }

  const plans = { start: planStart, tell: planTell, now: planNow, wait: planWait, needs: planNeeds, drop: planDrop, finish: planFinish, merge: planMerge, split: planSplit };
  /** One operation on its own. `conversation`: the ask whose conversation was sent something, when it isn't the answer's `ask`. */
  async function run(plan, args) {
    const p = await plan(args);
    const out = handle.tx(p.commit);
    changed(p.project);
    return { ok: true, ...out, ...(await sent(p.conversation ?? out.ask)) };
  }
  const start = (args) => run(planStart, args);
  const tell = (args) => run(planTell, args);
  const merge = (args) => run(planMerge, args);
  const split = (args) => run(planSplit, args);
  async function finish(args) {
    const p = await planFinish(args);
    const out = handle.tx(p.commit);
    changed(p.project);
    await pump();
    return { ok: true, ...out };
  }

  // ---- the sweep ----

  const openLines = async () => (await lineProjects()).flatMap((p) => store.openAsks(p, -1));
  const openWithConversation = async () => (await openLines()).filter((a) => a.work_session);

  /**
   * Does the main conversation behind `sid` have an open question card that no line holds? It may be about any line led there, so none of
   * them is picked up meanwhile. Never a reason to tie it.
   */
  async function looseCard(sid) {
    for (const s of parts(live(mainOf(sid)))) {
      for (const l of store.unfilled(s)) if (l.kind === "card" && (await card(l.ref))?.state === "open") return true;
    }
    return false;
  }

  /** Is something going on with the line, or already on its way to its conversation? */
  async function busy(a, jobs) {
    if (outbox().some((e) => e.lines?.includes(a.id) || (!isPost(e) && store.survivor(e.ask).id === a.id))) return true;
    const links = linksOf(a.id);
    const mine = links.filter((l) => l.kind === "run").map((l) => jobs.get(l.ref)).filter((j) => j && !j.supersededBy);
    if (mine.some((j) => RUN_LIVE.has(j.status) || j.status === "paused")) return true;
    for (const l of links) if (l.kind === "card" && (await card(l.ref))?.state === "open") return true;
    if (held().has(a.id)) return true; // a question on one of its work items
    if (!a.work_session) return looseCard(a.home_session);
    const work = live(a.work_session);
    // (between turns it may wait for a command of its own; what couldn't be read is left to the next sweep)
    return (await isRunning(work)) || (await inBackground(work)) !== false;
  }

  /** Is the line still as `a` was read? Asked inside the writing transaction: reading cards and conversations took a while. */
  const unchanged = (a) => {
    const x = store.ask(a.id);
    return x.state === "open" && !x.merged_into && x.updated_at === a.updated_at && x.picks === a.picks;
  };

  function giveUp(a) {
    handle.tx(() => {
      if (unchanged(a)) store.gaveUp(a.id);
    });
    changed(a.project_slug);
  }

  const asked = (a, reason) => `- ${a.id}: ${a.title} (${reason})${a.now_text ? ` | now: ${a.now_text}` : ""}${a.wait_text ? ` | it was waiting for: ${a.wait_text} (check whether that happened)` : ""}`;
  const pickText = (rows) => [
    "From Manta. These lines of the user's list are open, nothing is running for them, and they don't say why:",
    ...rows,
    `For each one, do one of these now: ${PICK_DO} A line you continue yourself gets a \`now\`.`,
  ].join("\n");
  const leadPicked = (session) => `ask:pickedLead:${session}`;

  /**
   * One message for all the lines given that `session`, a main conversation, leads; at most one every two hours, and only while idle.
   * A line sent back for a missing card goes alone, so a card asked in the reply has one certain line (ties.mjs); the others wait.
   */
  async function pickUpLead(session, lines, unread) {
    // A message of one of their projects is still being read: it may be about any of them.
    if (lines.some(({ line }) => unread.has(line.project_slug))) return;
    if (parts(session).some((sid) => now() - (value(leadPicked(sid)) ?? -Infinity) < LEAD_APART_MS)) return;
    if (await isRunning(session)) return;
    const { state } = await readSession(session);
    if (state === "missing") return lines.forEach(({ line }) => giveUp(line));
    if (state !== "found") return;
    handle.tx(() => {
      let due = lines.filter(({ line }) => unchanged(line));
      if (!due.length) return;
      const alone = due.find(({ line }) => value(checkKey(line.id))?.card);
      if (alone) due = [alone];
      for (const { line } of due) store.picked(line.id);
      keep(leadPicked(session), now());
      const ids = due.map(({ line }) => line.id);
      enqueue([prompt(ids[0], pickText(due.map((d) => asked(d.line, d.reason))), { kind: "lead", session, lines: ids, metadata: { ...PICK_UP, manta: { ...PICK_UP.manta, lines: ids } } })]);
    });
  }

  /**
   * Asks the conversation of each line to get it moving. `lines`: `[{line, reason}]`, `line` an open ask as just read, `reason` a few plain
   * words the prompt carries. A line with its own conversation gets a prompt there; the others go in one message per main conversation.
   * A line is left out while something is going on with it, or once its tries are used up. Each try is counted in the transaction that
   * queues it. A line whose conversation is gone is handed to the user.
   */
  async function pickUp(lines) {
    if (!lines.length) return;
    const jobs = new Map((await runs()).map((j) => [j.id, j]));
    const unread = new Set(store.pendingReadings(now() - READING_MS).map((r) => r.project_slug));
    const leads = new Map();
    for (const { line, reason } of lines) {
      try {
        if (line.gave_up || line.picks >= PICKS_MAX || (await busy(line, jobs))) continue;
        if (!line.work_session) {
          const session = live(mainOf(line.home_session));
          leads.set(session, [...(leads.get(session) ?? []), { line, reason }]);
          continue;
        }
        const { state } = await readSession(live(line.work_session));
        if (state === "missing") giveUp(line);
        if (state !== "found") continue;
        handle.tx(() => {
          if (!unchanged(line)) return;
          store.picked(line.id);
          enqueue([prompt(line.id, pickText([asked(line, reason)]))]);
        });
      } catch (e) {
        warn(`[asks] couldn't pick up ${line.id}: ${e?.message ?? e}`);
      }
    }
    for (const [session, theirs] of leads) {
      try {
        await pickUpLead(session, theirs, unread);
      } catch (e) {
        warn(`[asks] couldn't pick up the lines of ${session}: ${e?.message ?? e}`);
      }
    }
    await pump();
  }

  /**
   * The safety net: an open line that doesn't say why nothing moves, after two hours without movement, again two hours later, then it is
   * the user's. A sub-line or a reply that changes nothing is no movement: after a try only the timers count.
   */
  async function sweep() {
    await pump();
    const open = await openLines();
    if (!open.length) return;
    const jobs = new Map((await runs()).map((j) => [j.id, j]));
    const due = [];
    for (const a of open) {
      try {
        if (isExplained(a, now()) || (await busy(a, jobs))) continue;
        const picks = a.picks ?? 0;
        if (picks >= PICKS_MAX) {
          const answering = !a.work_session && (await isRunning(live(mainOf(a.home_session))));
          if (!answering && now() - a.picked_at >= GIVE_UP_MS) giveUp(a);
          continue;
        }
        let moved = a.picked_at;
        if (!picks) {
          const wrote = family(a.id).flatMap((x) => store.messagesOf(x)).map((m) => m.at);
          const done = linksOf(a.id).map((l) => (l.kind === "run" ? jobs.get(l.ref)?.finishedAt ?? 0 : 0));
          const talked = a.work_session ? (await readSession(live(a.work_session))).session?.time?.updated ?? 0 : 0;
          // Until it was tried, a fresh sub-line or a reopening is movement too.
          moved = Math.max(a.created_at, a.now_at ?? 0, store.openedAt(a.id), talked, ...wrote, ...done);
        }
        // A wait that has run out is looked at on the next sweep.
        const overdue = !picks && !!a.wait_text;
        if (overdue || now() - moved >= PICK_AFTER_MS) due.push({ line: a, moved, reason: overdue ? "what it waited for is due" : "nothing has moved for two hours" });
      } catch (e) {
        warn(`[asks] couldn't tell whether ${a.id} is idle: ${e?.message ?? e}`);
      }
    }
    await pickUp(due.sort((x, y) => x.moved - y.moved));
  }

  /** Where the conversations of open asks are now (the watcher of commands killed by a restart needs them). */
  const workSessions = async () => (await openWithConversation()).map((a) => live(a.work_session));

  // notes.mjs keeps its notes in this outbox. No transaction of its own here: the caller's, or the one statement.
  const outboxOf = { list: outbox, add: enqueue, patch: write, newId: mintPromptId };

  return { outbox: outboxOf, start, tell, finish, merge, split, plans, pump, sent, named, mainOf, looseCard, pickUp, sweep, finishes, workSessions, family, askOfSession: (sid) => askOfSession(store, thread, sid),
    sideChatOf: (sid) => sideChatOf(store, thread, sid), noteCleared: (from, to) => noteCleared(store, thread, from, to) };
}
