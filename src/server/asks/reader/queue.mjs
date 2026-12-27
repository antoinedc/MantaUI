// The reader (2026-12-27-asks-part-2-build §1 and §2): files each user message on the list of asks while Manta is answering. One message at
// a time per project, because each reading depends on the list the last one left. A reading that can't be made is `failed`, and then Manta
// files the message itself; `ask_reading`'s state is what lets only one of them open lines. Knows nothing of the method beyond its five fields.
import { askOfSession } from "../work.mjs";
import { method as versionA } from "./method.mjs";
import { assistantEvents, buildPacket, capMessage, isAssistantMessage, isUserMessage, messageAttachments, messageText } from "./packet.mjs";

const LIMIT_MS = 60_000; // for one reading, the retry included
const RERUN_MS = 60 * 60 * 1000;
const TRANSCRIPT = 80; // messages read to find what was said since the user's previous one
const LINES = 2000;

/** The method's model when the box has it, else the conversation's own. */
export function createModelFor({ listModels, lastUsedModel }) {
  return async (sessionId, wanted) => {
    const models = await listModels();
    if (models.some((m) => m.providerID === wanted.providerID && m.id === wanted.modelID)) return wanted;
    const own = await lastUsedModel(sessionId);
    if (!own) throw new Error(`this box has no ${wanted.modelID} and the conversation's model isn't known`);
    return own;
  };
}

/**
 * @param {object} deps
 * @param {(a: {instruction: string, model: object, signal: AbortSignal}) => Promise<string | {text: string, tokens?: object}>} deps.generate
 * @param {ReturnType<import("../store.mjs").createAskStore>} deps.store
 * @param {(sessionId: string, opts: {limit: number}) => Promise<object[]>} deps.listMessages  `{info, parts}`, oldest first
 * @param {(sessionId: string, wanted: {providerID: string, modelID: string}) => Promise<{providerID: string, modelID: string}>} deps.modelFor
 * @param {() => number} [deps.now]
 * @param {(project: string) => Promise<boolean>} deps.lineEnabled
 * @param {(sessionId: string) => Promise<{led: boolean, project: string|null, own: boolean}>} deps.facts  createSessionFacts
 * @param {(sessionId: string) => {parts: {sessionId: string}[]}} deps.thread  the handoff engine's `thread`
 * @param {(event: {kind: string, payload: object}) => void} deps.publish
 */
export function createReader({ generate, store, listMessages, modelFor, now = Date.now, lineEnabled, facts, thread, publish, method = versionA, warn = console.warn }) {
  for (const [name, dep] of Object.entries({ generate, store, listMessages, modelFor, lineEnabled, facts, thread, publish })) {
    if (!dep) throw new Error(`createReader needs ${name}`);
  }
  const waiting = new Map(); // messageId → { done: Promise, resolve }, until its reading ends
  const chains = new Map(); // project → the end of its queue
  let intake = Promise.resolve(); // keeps messages in the order they were accepted while their project is looked up

  const numberKey = (messageId) => `ask:reader:msg:${messageId}`;
  const numberOf = (messageId) => store.saved(numberKey(messageId))?.value;

  function expect(messageId) {
    let resolve;
    const done = new Promise((r) => (resolve = r));
    waiting.set(messageId, { done, resolve });
  }
  function end(messageId) {
    waiting.get(messageId)?.resolve();
    waiting.delete(messageId);
  }
  function enqueue(job) {
    const next = (chains.get(job.project) ?? Promise.resolve())
      .then(() => read(job))
      .catch((e) => warn(`[asks] the reading of ${job.messageId} broke off:`, e?.message ?? e))
      .finally(() => end(job.messageId));
    chains.set(job.project, next);
  }

  /**
   * The project whose list this conversation's messages go on; null when they aren't read (Manta's own chat, side chats, side chats off).
   * What is written inside a line belongs to that line: recorded as such, so it is never undecided, and not read.
   */
  async function projectOf(sessionId, messageId) {
    const f = await facts(sessionId);
    if (!f.led || !f.project || !(await lineEnabled(f.project))) return null; // Manta's own chat has no project
    const line = askOfSession(store, thread, sessionId);
    if (!line) return f.project;
    store.decide(messageId, line.id, sessionId, "inside");
    return null;
  }

  /** A card's answer belongs to the card's ask. Read only when the card had none (the send hook records which, before the send). */
  const answersAnAsk = (messageId) => store.decisions(messageId).includes("card") && !store.messagesOf("").some((m) => m.message_id === messageId);

  /** A message the box accepted from the user. Returns at once; the reading is queued. */
  function noteAccepted({ sessionId, messageId, text }) {
    if (waiting.has(messageId)) return;
    const at = now();
    expect(messageId);
    intake = intake.then(async () => {
      const project = await projectOf(sessionId, messageId);
      if (!project || answersAnAsk(messageId)) return end(messageId);
      const fresh = store.tx(() => {
        if (!store.addReading({ messageId, sessionId, project })) return false;
        const counter = `ask:reader:n:${project}`;
        const n = (store.saved(counter)?.value ?? 0) + 1;
        store.save(counter, "", n);
        store.save(numberKey(messageId), "", n);
        return true;
      });
      if (!fresh) return end(messageId);
      enqueue({ sessionId, messageId, project, text, at });
    }).catch((e) => {
      warn(`[asks] couldn't queue ${messageId} for reading:`, e?.message ?? e);
      end(messageId);
    });
  }

  /**
   * Waits up to `waitMs` for the readings of these messages, then says where each stands: `state` is the reading's (`none`: not read),
   * `decided` is `{opened: [{ask, title, sentences}], joined: [{ask, title, sentences}], unfiled}` once done, `{problems}` when failed.
   */
  async function settled(messageIds, waitMs) {
    let timer;
    const late = new Promise((r) => (timer = setTimeout(r, waitMs)));
    try {
      await Promise.race([Promise.all(messageIds.map((id) => waiting.get(id)?.done)), late]);
    } finally {
      clearTimeout(timer);
    }
    return messageIds.map((messageId) => {
      const row = store.reading(messageId);
      return { messageId, state: row?.state ?? "none", decided: row?.decided ? JSON.parse(row.decided) : null };
    });
  }

  /** The list as it is now, numbered by the messages the reader has seen in this project. */
  function lines(project) {
    return store.recentAsks(project, LINES).sort((a, b) => a.created_at - b.created_at).map((a) => {
      const used = [a, ...store.mergedInto(a.id)].flatMap((x) => store.messagesOf(x.id)).map((m) => numberOf(m.message_id)).filter(Boolean);
      const opened = numberOf(a.opened_message) ?? (used.length ? Math.min(...used) : 0);
      return { ask: a.id, title: a.title, opening: a.opening ?? "", state: a.state, opened, last: used.length ? Math.max(...used) : opened };
    });
  }

  async function makePacket({ sessionId, messageId, project, text, at }) {
    let all = await listMessages(sessionId, { limit: TRANSCRIPT });
    const index = all.findIndex((m) => m.info.id === messageId);
    const current = index < 0 ? null : all[index];
    // After a restart only the transcript knows what was written.
    const typed = text ?? (current ? messageText(current) : null);
    if (typed === null) throw new Error("the message isn't in the conversation");
    // A message still waiting to be taken into the running turn isn't in the transcript yet.
    let before = current ? all.slice(0, index) : all.filter((m) => (m.info.time?.created ?? 0) <= at);
    if (!before.some(isUserMessage)) {
      const parts = thread(sessionId).parts.map((p) => p.sessionId);
      const replaced = parts[parts.indexOf(sessionId) - 1];
      if (replaced) before = [...(await listMessages(replaced, { limit: TRANSCRIPT })), ...before];
    }
    const number = numberOf(messageId);
    const from = before.findLastIndex(isUserMessage); // -1: everything so far
    const previous = from < 0 ? null : before[from];
    const after = (previous && numberOf(previous.info.id)) ?? number - 1;
    const events = before.slice(from + 1).filter(isAssistantMessage).flatMap(assistantEvents).map((e) => ({ ...e, after }));
    const questions = before.filter(isAssistantMessage).flatMap(assistantEvents).filter((e) => e.kind === "question");
    const capped = capMessage(typed);
    return buildPacket({ lines: lines(project), events, message: { number, ...capped, questions, attachments: messageAttachments(current) } });
  }

  /** The one transaction: the lines and the reading's state together, and nothing when another writer moved the reading first. */
  function file(job, packet, raw, meta) {
    const { acts, unfiled } = method.decide(raw, packet);
    return store.tx(() => {
      if (store.reading(job.messageId)?.state !== "pending") return false;
      const opened = [];
      const joined = [];
      for (const act of acts) {
        if (act.do === "open") {
          const a = store.create({ project: job.project, title: act.title, session: job.sessionId, opening: act.opening, openedMessage: job.messageId });
          store.decide(job.messageId, a.id, job.sessionId, "opened");
          opened.push({ ask: a.id, title: a.title, sentences: act.sentences.map((n) => packet.sentences[n - 1]) });
        } else {
          const a = store.survivor(act.ask);
          store.decide(job.messageId, a.id, job.sessionId, "added");
          joined.push({ ask: a.id, title: a.title, sentences: act.sentences.map((n) => packet.sentences[n - 1]) });
        }
      }
      store.moveReading(job.messageId, "pending", { ...meta, state: "done", answer: raw, decided: { opened, joined, unfiled: unfiled.map((u) => ({ ...u, sentences: u.sentences.map((n) => packet.sentences[n - 1]) })) } });
      return acts.length > 0;
    });
  }

  async function read(job) {
    if (store.reading(job.messageId)?.state !== "pending") return;
    const started = now();
    const limit = new AbortController();
    let timer;
    const tooLate = new Promise((_, reject) => {
      timer = setTimeout(() => {
        limit.abort();
        reject(new Error(`no answer within ${LIMIT_MS / 1000} s`));
      }, LIMIT_MS);
    });
    tooLate.catch(() => {});
    const inTime = (promise) => Promise.race([promise, tooLate]);
    const meta = { version: method.version };
    let raw;
    let problems = null;
    try {
      const packet = await inTime(makePacket(job));
      meta.shown = Object.fromEntries(packet.list.map((l) => [l.id, l.ask]));
      const model = await inTime(modelFor(job.sessionId, method.model));
      meta.model = `${model.providerID}/${model.modelID}`;
      for (let attempt = 0; attempt < 2; attempt++) {
        const out = await inTime(generate({ instruction: method.build(packet, problems), model, signal: limit.signal }));
        raw = typeof out === "string" ? out : out.text;
        if (out?.tokens) meta.tokens = [...(meta.tokens ?? []), out.tokens];
        problems = method.check(raw, packet);
        if (!problems.length) {
          if (file(job, packet, raw, { ...meta, ms: now() - started })) publish({ kind: "asks.changed", payload: { project: job.project } });
          return;
        }
      }
    } catch (e) {
      problems = [String(e?.message ?? e)];
    } finally {
      clearTimeout(timer);
    }
    fail(job.messageId, problems, { ...meta, answer: raw, ms: now() - started });
  }

  function fail(messageId, problems, meta = {}) {
    warn(`[asks] the reading of ${messageId} failed: ${problems.join("; ")}`);
    store.moveReading(messageId, "pending", { ...meta, state: "failed", decided: { problems } });
  }

  /** At boot: readings of the last hour with no result run again; older ones are Manta's to file. */
  function start() {
    intake = intake.then(async () => {
      const since = now() - RERUN_MS;
      for (const row of store.pendingReadings(0)) {
        const { message_id: messageId, session_id: sessionId, project_slug: project, at } = row;
        if (waiting.has(messageId)) continue;
        if (at < since) fail(messageId, ["the box stopped before it was read"]);
        else if (!(await lineEnabled(project))) fail(messageId, ["side chats were turned off"]);
        else {
          expect(messageId);
          enqueue({ sessionId, messageId, project, at });
        }
      }
    }).catch((e) => warn("[asks] couldn't run the unfinished readings again:", e?.message ?? e));
    return intake;
  }

  return { noteAccepted, settled, start };
}
