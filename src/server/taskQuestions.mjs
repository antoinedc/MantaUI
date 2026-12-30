// taskQuestions.mjs — a specialist task's question that does NOT block the task
// (docs/superpowers/specs/2026-11-26-agents-screens.md §4).
//
// OpenCode's `question` tool blocks the calling turn until its form is replied to, which can't be changed from here. So a
// captured question is answered AT ONCE with a fixed placeholder (the task keeps working), the question waits in a store the
// chat and "Needs you" read, and the user's real answer is delivered later as a message: steered into the running turn, or as
// a continuation of a task that has finished.
//
// Non-blocking questions for EVERY session (spec 2026-12-15-non-blocking-questions §4): the same store and placeholder serve a task's question, a
// plain background job's (a tracker handler, a routine run), a subagent's and a chat's (one Manta leads, the user's own, an agent's conversation).
// A record's `owner` says where the user's answer goes: `job` → `delegate.deliverToTask`; `chat` / `agent-chat` → a message into the chat (steered
// into a running turn, else an ordinary send that starts one); `subagent` → the child while it runs, else ONE message to its parent.
//
// Dependency-injected like routines.mjs / agents.mjs: tests drive it with fakes and a temp root.
//
// LOCKS (one order, spec §4.7). Outermost first: the delegate's per-session resource lock → the delegate's jobs lock → THE
// STORE MUTEX HERE. The store mutex guards only reads and writes of `.questions.json`: no network call (`replyQuestion`,
// `deliverToTask`, `readMessageStrict`, `loadRecords`) ever runs under it. Every operation is read-decide-write inside the mutex,
// then I/O outside it, then a second short read-decide-write that records the outcome.
//
// Nothing here marks a question answered before its delivery succeeded: a refusal leaves it `open` with `error` set.
//
// DURABLE (spec 2026-12-17-unattended-work-reliability §4.D): a placeholder reply that fails (opencode's HTTP surface hiccups: "socket hang up") never
// takes the blocking path. The question stays stored `open` with `pendingReply`, the reply is retried (2, 5, 15, 30, 60 s, then every sweep) until it
// goes through, the form is no longer pending, or 15 minutes have passed. A question outlives its turn: it is the user's, not the turn's.

import fsPromises from "node:fs/promises";
import { accessSync, constants, readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { createMutex, writeJsonAtomic } from "./jsonStore.mjs";
import { createFileSnapshotCache } from "./fileSnapshot.mjs";
import { displayTitle } from "./jobTitle.mjs";
import { CARD_DISMISSED_REF } from "./chatCommandRules.mjs";
import { actOf, CONFIRM_REQUIRED, spokenPick, unconfirmedVoice, VOICE_CALL, voiceCovers } from "./tracker/settle.mjs";
import { acceptsFreeText, answerText, decisionFromForm, dismissText, placeholderAnswer, settledText, subagentAnswerText, subagentDismissText } from "./taskDecision.mjs";

export const QUESTIONS_FILE = ".questions.json";
/** Questions one session (one task, one chat, one subagent) may have waiting at the same time; the next one takes the old path (a job ends "needs a decision"; a chat leaves the form pending, and Needs you lists it). */
export const QUESTIONS_OPEN_MAX = 3;
const KEEP_MS = 7 * 24 * 60 * 60_000;
const STORE_MAX = 300;
/** A claim (an answer being delivered) younger than this may still be in flight: the sweep leaves it alone. */
const CLAIM_GRACE_MS = 90_000;
/** A capture younger than this may still be between its store write and its reply. */
const REPLY_GRACE_MS = 60_000;
const MILESTONE_MAX = 120;
/** The placeholder reply is retried after these waits; past the last one the sweep (every 60 s) goes on. */
export const REPLY_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** A reply that still hasn't gone through after this long is given up: the record fails and Needs you lists the pending form itself. */
const REPLY_GIVE_UP_MS = 15 * 60_000;
const REPLY_GIVE_UP = "The box couldn't answer the question's form for 15 minutes";
/** What opencode answers to a reply for a form that is no longer pending (answered, cancelled, its turn aborted) or whose session is gone. */
const FORM_SETTLED = /FormAlreadySettled|\b409\b/;
const SESSION_GONE = /SessionNotFound|\b404\b/;

const STORE_UNREADABLE = "Couldn't read the saved questions, so nothing was changed; try again";
const ALREADY_SENDING = "Already sending your answer";
/** An answer the box took in and then lost before it reached the asker (a restart, a crash, a delivery cut off after INFLIGHT_MAX_MS): the question is the user's again, with this reason (it names no cause: the sweep can't tell which it was). */
const ANSWER_LOST = "Your answer wasn't delivered; submit it again";
/** A delivery this process still has in flight is never judged lost by the sweep, up to this long (a delivery that hangs longer is settled like a lost one). */
const INFLIGHT_MAX_MS = 10 * 60_000;
const NO_SUCH_QUESTION = "That question no longer exists.";
const NEEDS_ANSWER = "Answer every question first.";
const TASK_GONE = "Its task no longer exists";
const CHAT_GONE = "Its conversation no longer exists";
const SETTLED_ALREADY = (why) => `Manta already settled it${why ? `: ${why}` : ""}`;
const TOO_OLD = "It was left unanswered for 7 days";
const WITHDRAWN = "It was withdrawn: it stopped mattering";
/** Why an agent may take its own card down, and what the asker is told. */
export const WITHDRAW_REASONS = Object.freeze({ answered_in_chat: "it was answered in the chat", done: "the work is done", plan_changed: "the plan changed", replaced: "another question replaced it" });
const NOT_YOURS = "That question isn't from this conversation, so it was left as it is.";
const BOX_CARD = "That card was put up by Manta (a merge or a setting): only the user can answer or dismiss it.";
const NOTE_HEAD = "Manta, about your waiting questions:";
const NOTE_FOOT = "A cleared question was not answered and this is not approval. To put one back, call question_withdraw with its id and restore: true.";
const ON_ITS_WAY = "The user's answer to that question is on its way, so it was left as it is.";
const NOT_WITHDRAWN = "That question wasn't withdrawn, so there is nothing to restore.";

class StoreError extends Error {}

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const mintMessageId = () => `msg_${randomUUID().replaceAll("-", "")}`;
// `tq_…` ids (a specialist task's question, before 15 Dec 2026) stay valid; every new capture is `sq_…`
const mintQuestionId = () => `sq_${randomBytes(8).toString("hex")}`;
const errorText = (e) => String(e?.message ?? e);

/** Why a question takes no answer any more, or null. (A withdrawn card says why here, yet `answer` still takes one for it.) */
function closedReason(q) {
  if (q.state === "dismissed") return "That question was dismissed.";
  if (q.state === "settled") return SETTLED_ALREADY(q.settled?.why);
  if (q.state === "failed" || q.state === "lapsed") return q.error ?? "That question can't be answered any more.";
  return null;
}

// What leaves the box: the contract's fields only (the bookkeeping of a capture / delivery stays here).
// eslint-disable-next-line no-unused-vars
const wire = ({ childSessionID, formID, pendingReply, fieldCount, sent, box, actKind, actOption, fromTask, restoredAt, item, notices, ...q }) => structuredClone(q);
// what answering would do: a card the box put up says it in `box.kind` (merge, settings); a captured question in what the settle check found
// (a box card's covered answer is its yes button, the first option)
const actFor = (q, settings) => actOf(q.box?.kind ?? q.actKind ?? null, settings, q.box ? q.questions[0]?.options?.[0]?.label : q.actOption);

// a question the engine still owes something for: waiting for the user, being delivered, or answered but not yet sent
const isLive = (q) => q.state === "open" || !!q.delivering || q.delivery === "continue-pending";

const plain = (q) => !!q && typeof q === "object" && typeof q.id === "string" && typeof q.rootJobId === "string";
const isTerminal = (r) => r?.status === "done" || r?.status === "failed" || r?.status === "stopped";

/** "You answered: …" — the labels and typed text of every question, short. */
const shortAnswer = (answer) =>
  cut(
    (Array.isArray(answer) ? answer : [])
      .map((a) => (Array.isArray(a) ? a.map(oneLine).filter(Boolean).join(", ") : ""))
      .filter(Boolean)
      .join("; "),
    MILESTONE_MAX,
  );

/**
 * @param {object} deps
 * @param {string} [deps.root]       ~/.manta/agents (the store is `<root>/.questions.json`)
 * @param {object} [deps.fs]         node:fs/promises
 * @param {() => number} [deps.now]
 * @param {(payload: {id: string, parentSessionID: string, rootJobId: string, state: string}) => void} deps.publish  a hint that a question changed
 * @param {object} deps.delegate     { rootJobOf(job), loadRecords(), deliverToTask(rootJobId, text, {messageID, steerOnly?, kept?}), addJobMilestone(rootJobId, text) — on the task's newest round }
 * @param {object} deps.oc           { replyQuestion({requestId, answers, sessionId}), readMessageStrict(sessionId, messageId), listQuestions(sessionId) }
 * @param {{ isBusy(sessionID: string): Promise<boolean>, send(a: {sessionId: string, text: string, messageID?: string, delivery?: "steer", origin?: string}): Promise<void>,
 *          exists?(sessionID: string): Promise<boolean>, liveEnd?(sessionID: string): Promise<string>,
 *          standIn?(sessionID: string): Promise<string | null | undefined> } | null} [deps.sessions]
 *   (`standIn`: for a hidden conversation no user reads, the chat that takes its place, null when there is none yet; undefined for any other session)
 *   what a chat's or a subagent's answer needs: is a session running, send a message into one (through the handoff admission seam), does it still exist,
 *   and where a handed-off chat lives now
 * @param {{ runExclusive(fn: () => Promise<any>): Promise<any> }} [deps.mutex]  the store mutex (a test seam)
 * @param {(() => Promise<object>) | null} [deps.policy]  the user's CURRENT autonomy policy, read strictly: what `act` (and the spoken-answer gate) is computed from
 * @param {(job: object) => string | null | Promise<string | null>} [deps.projectOf]  the registry slug of a task's folder
 * @param {(fn: () => void) => void} [deps.defer]  runs `fn` after the current response has been written (default `setImmediate`)
 * @param {{ warn?: Function }} [deps.log]
 */
export function createTaskQuestions({
  root = statePath("agents"),
  fs = fsPromises,
  now = () => Date.now(),
  publish = () => {},
  delegate,
  oc,
  mutex = createMutex(),
  projectOf = null,
  policy = null,
  sessions = null,
  context = null, // the context text of a question (work modes W5b, work/contextKeys.mjs `createQuestionContext`): `raiseQuestion(q)` when one is stored open, `settleQuestion(q)` when it leaves the user's list
  afterCapture = null, // (question, form) → called once a question has been stored and its form answered: the settle check (spec 2026-12-15 §5.4) hangs here
  schedule = (fn, ms) => setTimeout(fn, ms).unref?.(), // (a test seam: the reply retries wait on it)
  defer = (fn) => setImmediate(fn), // (a test seam: an answer is delivered after the response that took it in)
  linkAsk = null, // `asks.link`: which ask a new card belongs to
  linkTimeoutMs = 5_000,
  askQuestions = null, // side chats (asks/questions.mjs): { shownIn(sessionID), shownBy(cardId) }, or undefined while they aren't built yet
  itemFacts = null, // ({ itemId } | { project, number }) → { id, number, project, state, mergedInto, closedAt } | null (the tracker's read)
  post = null, // (sessionID, text, messageID) → one message of Manta's into a chat (the clearing notes); throws when it can't be sent
  log = console,
} = {}) {
  const file = join(root, QUESTIONS_FILE);
  // the parsed list the display reads share (frozen): parsed again only when the file changed
  const shaped = (doc) => !!doc && typeof doc === "object" && !Array.isArray(doc) && Array.isArray(doc.questions) && doc.questions.every(plain);
  const snapshot = createFileSnapshotCache({ select: (doc) => doc?.questions, validate: shaped });
  // cards the box itself put up (`raise`): `kind` → who takes the user's answer
  const boxHandlers = new Map();
  let cache = null; // the last list read or written, for the synchronous questions (hasOpen / openCountFor)

  function primeSync() {
    if (cache) return cache;
    try {
      const doc = JSON.parse(readFileSync(file, "utf-8"));
      cache = Array.isArray(doc?.questions) ? doc.questions.filter(plain) : [];
    } catch {
      cache = [];
    }
    return cache;
  }

  /** The settings `act` is computed from; null when they can't be read (every question then needs a tap). */
  async function readPolicy() {
    try {
      return (await policy?.()) ?? null;
    } catch (e) {
      log.warn?.(`[task-questions] couldn't read the autonomy settings: ${errorText(e)}`);
      return null;
    }
  }

  /** The action the settle check found for a question that stays the user's, and the offered answer it judged (no other words are kept as covered). */
  async function noteKind(id, kind, option) {
    try {
      const noted = await mutate((list) => {
        const q = list.find((x) => x.id === id);
        if (!q || q.box || q.state !== "open") return { write: false, result: null };
        const only = q.questions.length === 1 && q.questions[0].multiple !== true ? q.questions[0] : null;
        const offered = only?.options?.some((o) => o.label === option) ? option : undefined;
        if (q.actKind === kind && q.actOption === offered) return { write: false, result: null };
        q.actKind = kind;
        q.actOption = offered;
        return { write: true, result: wire(q) };
      });
      if (noted) hint(noted);
    } catch (e) {
      log.warn?.(`[task-questions] couldn't keep what ${id} would do (it needs a tap): ${errorText(e)}`);
    }
  }

  /** The store. `strict`: a missing file is empty, anything unreadable THROWS (every mutation reads this way: never saved over). */
  async function readStore({ strict = false } = {}) {
    let text;
    try {
      text = await fs.readFile(file, "utf-8");
    } catch (e) {
      if (e?.code === "ENOENT") return [];
      if (strict) throw new StoreError(STORE_UNREADABLE);
      return null;
    }
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      if (strict) throw new StoreError(STORE_UNREADABLE);
      return null;
    }
    if (!shaped(doc)) {
      if (strict) throw new StoreError(STORE_UNREADABLE);
      return null;
    }
    return doc.questions;
  }

  const unsent = (q) => Object.entries(q.notices ?? {}).filter(([, n]) => !n.sentAt);

  // open and in-flight questions are never evicted here (the sweep lapses the ones nothing can answer); the rest go after a week
  // (a lapsed one counts from when it lapsed), and the cap drops the oldest of them first, never a withdrawn one (restorable all that week)
  // or one whose note is still to be sent
  function prune(list) {
    const t = now();
    let out = list.filter((q) => isLive(q) || t - (q.lapsedAt ?? q.answeredAt ?? q.askedAt ?? 0) <= KEEP_MS);
    if (out.length > STORE_MAX) {
      const droppable = out.filter((q) => !isLive(q) && !q.withdrawn && unsent(q).length === 0).sort((a, b) => (a.askedAt ?? 0) - (b.askedAt ?? 0));
      const drop = new Set(droppable.slice(0, out.length - STORE_MAX).map((q) => q.id));
      out = out.filter((q) => !drop.has(q.id));
    }
    return out;
  }

  /**
   * One read-decide-write under the store mutex. `fn(list)` is SYNCHRONOUS (no I/O may happen under the mutex): it edits the list
   * in place and returns `{ write, result }`. Throws StoreError when the store can't be read.
   */
  function mutate(fn) {
    return mutex.runExclusive(async () => {
      const list = await readStore({ strict: true });
      const { write, result } = fn(list);
      if (write) {
        const next = prune(list);
        try {
          await writeJsonAtomic(file, `${JSON.stringify({ version: 1, questions: next }, null, 2)}\n`);
        } finally {
          snapshot.invalidate(file); // an mtime can repeat within one clock tick
        }
        cache = next;
      } else {
        cache = list;
      }
      return result;
    });
  }

  /** Display reads: anything unreadable is "nothing to show", and the last good picture stays for the synchronous reads. */
  async function readLoose() {
    const list = await mutex.runExclusive(() => {
      try {
        return snapshot.getStrict(file, []);
      } catch {
        return null;
      }
    });
    if (list) cache = list;
    return list ?? [];
  }

  /**
   * Strict display reads: the same cached list (shared and frozen: copy before changing), parsed again only when the file changed. A
   * missing file is empty, anything unreadable throws.
   */
  function readShared() {
    return mutex.runExclusive(() => {
      try {
        try {
          accessSync(file, constants.R_OK); // a permission change leaves the cache's key (mtime, size, inode) as it was
        } catch (e) {
          if (e?.code !== "ENOENT") throw e;
        }
        cache = snapshot.getStrict(file, []);
      } catch {
        throw new StoreError(STORE_UNREADABLE);
      }
      return cache;
    });
  }

  function hint(q) {
    // every change of a question goes through here: one that is no longer open (answered, dismissed, settled by Manta, lapsed, failed) is never written about again
    if (q.state !== "open") context?.settleQuestion(q);
    const say = (parentSessionID) => {
      try {
        publish({ id: q.id, parentSessionID, rootJobId: q.rootJobId, state: q.state });
      } catch (e) {
        log.warn?.(`[task-questions] couldn't publish a hint: ${errorText(e)}`);
      }
    };
    say(q.parentSessionID);
    // an ask's card shows in its working and its main conversation too
    askQuestions?.shownBy(q.id)?.then(
      (shown) => {
        for (const sid of shown ?? []) if (sid !== q.parentSessionID) say(sid);
      },
      (e) => log.warn?.(`[task-questions] couldn't find the conversations that show ${q.id}: ${errorText(e)}`),
    );
    // a chat that was handed off lives on in its successor, which only refetches on a hint naming it: say it for the live end too
    sessions?.liveEnd?.(q.parentSessionID).then(
      (live) => {
        if (live && live !== q.parentSessionID) say(live);
      },
      (e) => log.warn?.(`[task-questions] couldn't find the live conversation of ${q.id}: ${errorText(e)}`),
    );
  }

  async function milestone(jobId, text) {
    try {
      await delegate.addJobMilestone?.(jobId, text);
    } catch (e) {
      log.warn?.(`[task-questions] couldn't add a milestone to ${jobId}: ${errorText(e)}`);
    }
  }

  const rootOf = (job) => delegate.rootJobOf(job);

  /** Where each of these conversations lives now (a handed-off one: its successor). One that can't be resolved stands for itself. */
  async function liveEnds(sessionIds) {
    const live = new Map();
    if (!sessions?.liveEnd) return live;
    for (const sid of new Set(sessionIds)) {
      try {
        live.set(sid, (await sessions.liveEnd(sid)) ?? sid);
      } catch {
        live.set(sid, sid);
      }
    }
    return live;
  }

  /**
   * Send a word to the task, no lock held. A refusal — a returned sentence or a throw — is `{ failed: true, error }`. `kept`: this store holds the text
   * as an answer, so the sweep can send it later.
   */
  async function sendToTask(rootJobId, text, messageID, { kept }) {
    let res;
    try {
      res = await delegate.deliverToTask(rootJobId, text, { messageID, kept });
    } catch (e) {
      res = { error: `Couldn't send your answer: ${errorText(e)}` };
    }
    if (!res || typeof res.error === "string" || !res.delivery) return { failed: true, error: typeof res?.error === "string" ? res.error : "Couldn't send your answer." };
    return { failed: false, delivery: res.delivery };
  }

  /** The newest round of a task: nothing supersedes it (highest attempt as the tie-break). */
  function newestRound(records, rootJobId) {
    const rounds = records.filter((r) => rootOf(r) === rootJobId);
    const live = rounds.filter((r) => !r.supersededBy);
    const pool = live.length > 0 ? live : rounds;
    return pool.reduce((best, r) => (!best || (r.attempt ?? 1) > (best.attempt ?? 1) || ((r.attempt ?? 1) === (best.attempt ?? 1) && (r.createdAt ?? 0) >= (best.createdAt ?? 0)) ? r : best), null);
  }

  const ownerKind = (q) => q?.owner?.kind ?? "job";

  /**
   * A message into a session: steered into a running turn, else an ordinary send that starts one. `steerOnly`: nothing when idle. `origin`: "user" for the
   * user's own answer or dismissal; "settled" for what Manta says in the user's place (never the user's words: a lead turn answering it has the lead's rights).
   * The user's own goes marked `cardAnswer`: a press on a card, not a message they wrote in that chat, so it never moves the project chat.
   */
  async function sendIntoSession(sessionID, text, messageID, { steerOnly = false, origin = "user", dismissed = false } = {}) {
    if (!sessions) return { failed: true, error: "Answers to chats aren't available on this box yet" };
    try {
      const busy = await sessions.isBusy(sessionID);
      if (!busy && steerOnly) return { failed: false, delivery: "none" };
      // a dismissed card is the user's doing but no answer: it opens no turn for an "Ask" action (chatCommandRules.mjs)
      await sessions.send({ sessionId: sessionID, text, messageID, origin, ...(dismissed ? { sourceRef: CARD_DISMISSED_REF } : {}), ...(origin === "user" ? { cardAnswer: true } : {}), ...(busy ? { delivery: "steer" } : {}) });
      return { failed: false, delivery: busy ? "steer" : "send" };
    } catch (e) {
      return { failed: true, error: `Couldn't send your answer: ${errorText(e)}` };
    }
  }

  /**
   * Deliver the user's word (`text`; `parentText` for a subagent that has already ended) to where the question was asked, no lock held.
   * `{ failed:false, delivery }` | `{ failed:true, error }`.
   */
  async function deliver(q, { text, parentText, messageID, steerOnly = false, origin = "user", dismissed = false }) {
    if (q.box) {
      // a card the box put up: the answer is for the part of the box that asked, never a message in the chat
      const handle = boxHandlers.get(q.box.kind);
      if (!handle) return { failed: true, error: "Manta can't take that answer yet; try again in a moment." };
      return handle(q, dismissed ? { dismissed: true } : { answer: q.answer });
    }
    const kind = ownerKind(q);
    if (kind === "job") {
      return steerOnly ? sendToTaskSteerOnly(q.rootJobId, text, messageID) : sendToTask(q.rootJobId, text, messageID, { kept: origin === "user" });
    }
    if (kind === "subagent") {
      let busy;
      try {
        busy = sessions ? await sessions.isBusy(q.sessionID) : false;
      } catch (e) {
        return { failed: true, error: `Couldn't send your answer: couldn't check whether the subagent is still running (${errorText(e)})` };
      }
      if (busy) return sendIntoSession(q.sessionID, text, messageID, { steerOnly, origin, dismissed });
      // it ended: its parent hears of it ONCE. A job's session is reached through the job (steer / continuation); any other parent is messaged
      // (a dismissed question keeps no text: nothing would send it later)
      if (q.rootJobId) return steerOnly ? sendToTaskSteerOnly(q.rootJobId, parentText, messageID) : sendToTask(q.rootJobId, parentText, messageID, { kept: origin === "user" && !dismissed });
      return sendIntoSession(q.owner?.parentSessionID ?? q.parentSessionID, parentText, messageID, { steerOnly: false, origin, dismissed });
    }
    return sendIntoSession(q.sessionID, text, messageID, { steerOnly, origin, dismissed });
  }
  async function sendToTaskSteerOnly(rootJobId, text, messageID) {
    const res = await delegate.deliverToTask(rootJobId, text, { messageID, steerOnly: true });
    return typeof res?.error === "string" ? { failed: true, error: res.error } : { failed: false, delivery: res?.delivery ?? "none" };
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // capture
  // ---------------------------------------------------------------------------------------------------------------------

  const say = (line) => log.info?.(line);

  /** Is this form still waiting for a reply? "pending" | "gone" (answered, cancelled, its turn aborted, its session deleted) | "unknown" (opencode can't say right now). */
  async function formState(sessionId, formID, err) {
    if (err && FORM_SETTLED.test(errorText(err))) return "gone";
    try {
      const forms = (await oc.listQuestions?.(sessionId, { strict: true })) ?? [];
      return forms.some((f) => f?.id === formID) ? "pending" : "gone";
    } catch (e) {
      return SESSION_GONE.test(errorText(e)) ? "gone" : "unknown";
    }
  }

  // forms whose placeholder reply is being retried by a timer here (the sweep leaves those alone); how many retries each has had
  const retrying = new Set();
  const replyTries = new Map();

  /** What the form of card `id` is answered with: it names the card and the other open ones its asker may take down. */
  async function cardNote(id) {
    const list = await readLoose();
    const card = list.find((q) => q.id === id);
    if (!card) return placeholderAnswer({ id });
    // only a chat (or an agent's own conversation) can notify: a task's or a subagent's asker is not told to
    const remind = !card.box && (card.owner?.kind === "chat" || card.owner?.kind === "agent-chat");
    const others = list.filter((q) => q.id !== id && q.state === "open" && !q.box);
    const asker = (await liveEnds([card.sessionID])).get(card.sessionID) ?? card.sessionID;
    // the reply must go out whatever can't be read here: the list is then shorter, and the log says why
    let records = null;
    try {
      records = (await delegate.loadRecords?.()) ?? null;
    } catch (e) {
      log.warn?.(`[task-questions] couldn't read the tasks: ${errorText(e)}`);
    }
    const mine = [];
    for (const q of others) {
      try {
        if (await isFromConversation(q, asker, records)) mine.push(q);
      } catch (e) {
        log.warn?.(`[task-questions] couldn't tell whose ${q.id} is, so it isn't listed: ${errorText(e)}`);
      }
    }
    return placeholderAnswer({ id, remind, others: mine.map((q) => ({ id: q.id, question: q.questions[0]?.question })) });
  }

  /** One stored question's bookkeeping after its form's reply: `fn(q)` edits it. No-op (null) when it is gone or no longer waiting on the reply. */
  async function updateWaiting(recId, fn) {
    try {
      return await mutate((list) => {
        const q = list.find((x) => x.id === recId);
        if (!q || !q.pendingReply) return { write: false, result: null };
        q.pendingReply = false;
        fn(q);
        return { write: true, result: wire(q) };
      });
    } catch (e) {
      log.warn?.(`[task-questions] couldn't record the reply to ${recId} (the sweep will): ${errorText(e)}`);
      return null;
    }
  }

  /**
   * One placeholder reply that is being retried. `target`: `{ formID, sessionId, fields, recId (null: no record of its own), cardId (the card the form is told about), since }`.
   * @returns {Promise<"done" | "retry">}
   */
  async function attemptReply(target) {
    const n = (replyTries.get(target.formID) ?? 0) + 1;
    replyTries.set(target.formID, n);
    if (target.recId) {
      // the record is gone (a retire, a prune) or no longer waiting on the reply: nothing to do
      let waiting = false;
      try {
        waiting = await mutate((list) => ({ write: false, result: list.some((x) => x.id === target.recId && x.pendingReply) }));
      } catch (e) {
        log.warn?.(`[task-questions] ${errorText(e)}`);
        return "retry";
      }
      if (!waiting) return "done";
    }
    say(`[supervise] question-reply-retry form=${target.formID} try=${n}`);
    try {
      const note = await cardNote(target.cardId ?? target.recId);
      await oc.replyQuestion({ requestId: target.formID, sessionId: target.sessionId, answers: Array.from({ length: target.fields }, () => [note]) });
    } catch (e) {
      log.warn?.(`[task-questions] retrying the reply to ${target.formID} failed: ${errorText(e)}`);
      if ((await formState(target.sessionId, target.formID, e)) === "gone") {
        // the form is settled: its turn is over (or the reply had gone through before the connection dropped). The question is still the user's, so it stays open
        if (target.recId) {
          const q = await updateWaiting(target.recId, () => {});
          if (q) await finishCapture(q, null);
        }
        return "done";
      }
      if (now() - target.since > REPLY_GIVE_UP_MS) {
        if (target.recId) {
          const q = await updateWaiting(target.recId, (x) => {
            if (x.state === "open") {
              x.state = "failed";
              x.error = REPLY_GIVE_UP;
            }
          });
          if (q) hint(q);
        }
        return "done";
      }
      return "retry";
    }
    if (target.recId) {
      const q = await updateWaiting(target.recId, () => {});
      if (q) await finishCapture(q, null);
    }
    return "done";
  }

  /** The timer loop of a reply that failed: 2, 5, 15, 30, 60 s, then the sweep takes over. */
  function startReplyRetry(target) {
    if (retrying.has(target.formID)) return;
    retrying.add(target.formID);
    replyTries.set(target.formID, 0);
    const arm = () => {
      const delay = REPLY_RETRY_MS[replyTries.get(target.formID) ?? 0];
      if (delay === undefined) {
        retrying.delete(target.formID); // the sweep goes on from here
        return;
      }
      schedule(async () => {
        let outcome = "retry";
        try {
          outcome = await attemptReply(target);
        } catch (e) {
          log.warn?.(`[task-questions] retrying the reply to ${target.formID} failed: ${errorText(e)}`);
        }
        if (outcome === "retry") arm();
        else {
          retrying.delete(target.formID);
          replyTries.delete(target.formID);
        }
      }, delay);
    };
    arm();
  }

  /** A question is in: the task's milestone, the hint, and the settle check — which runs beside the session's own work: nothing waits for it, and nothing it does can undo the capture. */
  async function finishCapture(q, form) {
    if (q.rootJobId) await milestone(q.rootJobId, `Asked you: ${cut(oneLine(q.questions?.[0]?.question), MILESTONE_MAX)}`);
    hint(q);
    try {
      void Promise.resolve(afterCapture?.(structuredClone(q), form)).catch((e) => log.warn?.(`[task-questions] the check of ${q.id} failed: ${errorText(e)}`));
    } catch (e) {
      log.warn?.(`[task-questions] the check of ${q.id} failed: ${errorText(e)}`);
    }
  }

  /**
   * Ties a card just stored to its ask (asks spec §2.4), from the session that asked. Before the form is answered, while the reply that raised it
   * is still the current one. It never stops a card: a failure or a slow store is logged.
   */
  async function tieCard(id, fromSession) {
    if (!linkAsk) return;
    let timer;
    try {
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`took more than ${linkTimeoutMs} ms`)), linkTimeoutMs); });
      await Promise.race([linkAsk({ kind: "card", ref: id, fromSession }), late]);
    } catch (e) {
      log.warn?.(`[task-questions] couldn't tie the card ${id} to its ask: ${errorText(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The shared capture: stores the question open (unless this session already has the same one open), answers the form with the placeholder, then
   * records that the reply happened. `base` is the record's owner-specific part. `reply: false` (a form whose turn is already over, nothing left
   * to reply to) and `bypassLimit` (it is lost otherwise) are for a question kept after its turn died.
   * A reply that FAILS is retried (spec 2026-12-17 §4.D1); a form that is no longer pending leaves the question open. Only a store that can't be written takes the old path.
   * @returns {Promise<{captured: true, id: string} | {captured: false, reason: "free-text" | "no-question" | "limit" | "store"}>}
   *   `captured:false` means NOTHING was stored or replied: the caller takes the old path.
   */
  async function store(form, base, { reply = true, bypassLimit = false, asker = form.sessionID } = {}) {
    // (a form whose turn is over gets no reply, so a form that forbids typing is no obstacle: its answer is a message either way)
    if (reply && !acceptsFreeText(form)) return { captured: false, reason: "free-text" };
    const decision = decisionFromForm(form, now());
    if (!decision) return { captured: false, reason: "no-question" };
    const fields = Array.isArray(form.fields) ? form.fields.length : decision.questions.length;
    const rec = {
      id: mintQuestionId(),
      ...base,
      questions: decision.questions,
      state: "open",
      askedAt: now(),
      answeredAt: null,
      answer: null,
      delivery: null,
      delivering: null,
      error: null,
      formID: form.id,
      fieldCount: fields,
      pendingReply: reply,
    };
    // (a handed-off conversation's successor asking the card it already has: compared where the conversation lives now, resolved before the mutex)
    const ends = await liveEnds([rec.sessionID, ...(await readLoose()).filter((q) => q.state === "open").map((q) => q.sessionID)]);
    const end = (sid) => ends.get(sid) ?? sid;
    const words = (q) => JSON.stringify((q.questions ?? []).map((x) => oneLine(x.question)));
    const sameQuestion = (q) => q.state === "open" && end(q.sessionID) === end(rec.sessionID) && words(q) === words(rec);

    let stored;
    try {
      stored = await mutate((list) => {
        // the same session asking the same thing again while it is still open: no second card; the model hears the placeholder again
        const again = list.find(sameQuestion);
        if (again) return { write: false, result: { dup: again.id } };
        // (a card moved here from a finished task is not one of this session's own questions)
        const mine = (q) => q.state === "open" && !q.fromTask && (rec.rootJobId ? q.rootJobId === rec.rootJobId : q.sessionID === rec.sessionID);
        if (!bypassLimit && list.filter(mine).length >= QUESTIONS_OPEN_MAX) return { write: false, result: "limit" };
        list.push(rec);
        return { write: true, result: "stored" };
      });
    } catch (e) {
      log.warn?.(`[task-questions] ${errorText(e)}`);
      return { captured: false, reason: "store" };
    }
    if (stored === "limit") return { captured: false, reason: "limit" };
    if (stored === "stored") context?.raiseQuestion(rec); // its context text is written later, in the 60 s pass (the same question asked again, `dup`, is not raised twice)
    if (stored === "stored") await tieCard(rec.id, asker);

    // the placeholder goes to the form, no lock held: the session's turn goes on.
    let replied = reply ? "no" : "n/a";
    if (reply) {
      try {
        const note = await cardNote(stored?.dup ?? rec.id);
        await oc.replyQuestion({ requestId: form.id, sessionId: form.sessionID, answers: form.fields.map(() => [note]) });
        replied = "yes";
      } catch (e) {
        log.warn?.(`[task-questions] replying to the question of ${rec.sessionID} failed: ${errorText(e)}`);
        if ((await formState(form.sessionID, form.id, e)) === "gone") {
          // the form is settled: its turn ended meanwhile, or the reply had gone through before the connection dropped. The question is still the user's:
          // it stays stored `open` (exactly as a retry that finds the form settled leaves it); only a store that can't be written takes the old path
          replied = "gone";
        } else {
          // a hiccup of opencode's HTTP surface: the question stays stored and the reply is retried; the old blocking path is never taken for it
          startReplyRetry({ formID: form.id, sessionId: form.sessionID, fields, recId: stored?.dup ? null : rec.id, cardId: stored?.dup ?? rec.id, since: stored?.dup ? now() : rec.askedAt });
        }
      }
    }
    if (stored?.dup) return { captured: true, id: stored.dup };
    if (replied === "yes" || replied === "gone") {
      try {
        await mutate((list) => {
          const q = list.find((x) => x.id === rec.id);
          if (q) q.pendingReply = false;
          return { write: !!q, result: null };
        });
      } catch (e) {
        log.warn?.(`[task-questions] couldn't record the reply to ${rec.id} (the sweep will): ${errorText(e)}`);
      }
    }
    // (a reply still being retried finishes the capture once it has gone through)
    if (replied !== "no") await finishCapture(wire(rec), form);
    else hint(rec);
    return { captured: true, id: rec.id };
  }

  /**
   * A question form raised in a session of a running, Manta-owned background job (a specialist's task, a plain job, a tracker handler, a routine run):
   * the ROOT session of the job, or (`subagent`) a subagent below it. Stored open, the form answered with the placeholder.
   */
  async function capture(form, job, { subagent = null } = {}) {
    let project = null;
    try {
      project = (await projectOf?.(job)) ?? null;
    } catch {
      project = null; // the grid shows "—": never a reason to lose a question
    }
    const agent = typeof job.agent === "string" ? job.agent : "";
    return store(form, {
      rootJobId: rootOf(job),
      jobId: job.id,
      ...(job.item?.id ? { item: { id: job.item.id } } : {}),
      owner: subagent ? { kind: "subagent", jobId: job.id, title: subagent.title ?? "", parentSessionID: subagent.parentSessionID ?? job.childSessionID } : { kind: "job", jobId: job.id },
      sessionID: form.sessionID,
      parentSessionID: job.parentSessionID,
      agentSlug: agent.startsWith("agent-") ? agent.slice("agent-".length) : null,
      agentName: typeof job.agentName === "string" && job.agentName ? job.agentName : agent.replace(/^agent-/, "") || "Agent",
      project,
      taskName: displayTitle(job),
      childSessionID: form.sessionID,
    }, { asker: subagent ? job.childSessionID : form.sessionID }); // a task's subagent asks for the task
  }

  const sessionBase = (form, ctx) => ({
    rootJobId: "",
    jobId: "",
    owner: ctx.kind === "subagent" ? { kind: "subagent", title: ctx.subagent?.title ?? ctx.title ?? "", parentSessionID: ctx.subagent?.parentSessionID ?? ctx.parentSessionID } : { kind: ctx.kind, ...(ctx.agentSlug ? { agentSlug: ctx.agentSlug } : {}) },
    sessionID: form.sessionID,
    parentSessionID: ctx.parentSessionID ?? form.sessionID,
    agentSlug: ctx.agentSlug ?? null,
    agentName: ctx.agentName || "Manta",
    project: ctx.project ?? null,
    taskName: ctx.title ?? "",
    childSessionID: form.sessionID,
  });
  /**
   * A question form raised in a session no job owns: a chat (one Manta leads, the user's own), an agent's conversation, or a subagent of either.
   * `ctx`: `{ kind: "chat" | "agent-chat" | "subagent", parentSessionID, title, agentSlug?, agentName, project?, subagent?: { title, parentSessionID } }`.
   */
  // a subagent asks for the chat it belongs to
  const askerOf = (form, ctx) => (ctx.kind === "subagent" ? (ctx.parentSessionID ?? form.sessionID) : form.sessionID);
  function captureSession(form, ctx) {
    return store(form, sessionBase(form, ctx), { asker: askerOf(form, ctx) });
  }

  /**
   * A question form whose turn died while the box held it uncaptured (its capture was refused, or never ran): the form is gone with the turn, so it is
   * stored from the `form.created` payload the box already received, as an ordinary open question (nothing to reply to; the limit doesn't apply: it
   * would be lost). The user's answer then reaches the chat like any other. `ctx` is `captureSession`'s.
   */
  function keepAborted(form, ctx) {
    return store(form, sessionBase(form, ctx), { reply: false, bypassLimit: true, asker: askerOf(form, ctx) });
  }

  /**
   * A card the box itself puts up in a chat (the merge card, agentMerge.mjs): an ordinary open question of that chat, but the user's
   * answer goes to the `onBoxAnswer` handler of `box.kind` (with `box`), and Manta never settles it. `result` is shown with the card and is
   * no part of its identity. A card with the same `box` that is
   * still open is that card: its id comes back and no second one is put up.
   * @returns {Promise<{ok: true, id: string} | {ok: false, error: string}>}
   */
  async function raise({ sessionID, project = null, question, options = [], box, result }) {
    const rec = {
      id: mintQuestionId(),
      ...sessionBase({ sessionID }, { kind: "chat", parentSessionID: sessionID, project, title: "" }),
      questions: [{ question, options, multiple: false }],
      state: "open",
      askedAt: now(),
      answeredAt: null,
      answer: null,
      delivery: null,
      delivering: null,
      error: null,
      pendingReply: false,
      box,
      ...(result && { result }),
    };
    let id;
    try {
      id = await mutate((list) => {
        const open = list.find((q) => q.state === "open" && isDeepStrictEqual(q.box, box));
        if (open) return { write: false, result: open.id };
        list.push(rec);
        return { write: true, result: rec.id };
      });
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
    if (id !== rec.id) return { ok: true, id };
    context?.raiseQuestion(wire(rec));
    await tieCard(rec.id, sessionID);
    hint(rec);
    return { ok: true, id: rec.id };
  }

  /** Take down a card that no longer applies (the box put it up): it leaves the user's list, with the reason. */
  async function withdraw(id, why) {
    const gone = await mutate((list) => {
      const q = list.find((x) => x.id === id);
      if (!q || q.state !== "open" || q.delivering) return { write: false, result: null };
      q.state = "lapsed";
      q.lapsedAt = now();
      q.error = why;
      return { write: true, result: wire(q) };
    });
    if (gone) hint(gone);
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // withdraw / restore: an agent takes down a card of its own conversation that stopped mattering. A withdrawn card is `lapsed` with `withdrawn`:
  // it is never an answer or an approval.
  // ---------------------------------------------------------------------------------------------------------------------

  /** The chat a card belongs to (a task's card: where the task's newest round reports, which a handoff re-points). */
  function chatOf(q, records) {
    const round = q.rootJobId && records ? newestRound(records, q.rootJobId) : null;
    return round?.parentSessionID ?? q.parentSessionID;
  }

  /** The conversation that has a card's chat now: a hidden one's stand-in (null: none yet), else where the chat lives. Its notes go there, and it may act on the card. */
  async function cardChat(q, records) {
    const chat = chatOf(q, records);
    const standIn = await sessions?.standIn?.(chat);
    if (standIn !== undefined) return standIn;
    return (await liveEnds([chat])).get(chat) ?? chat;
  }

  /** Is `caller` the card's asking session (where it lives now) or its chat? */
  async function isFromConversation(q, caller, records) {
    const asking = q.sessionID ?? q.childSessionID;
    if (asking && ((await liveEnds([asking])).get(asking) ?? asking) === caller) return true;
    return (await cardChat(q, records)) === caller;
  }

  const revive = (q) => {
    q.state = "open";
    q.error = null;
    q.restoredAt = now();
    delete q.lapsedAt;
    delete q.withdrawn;
  };

  /** One stored card `caller` may act on, as it is now: `{ q }` or `{ error }`. */
  async function cardOf(caller, id) {
    const q = (await mutate((list) => ({ write: false, result: structuredClone(list.find((x) => x.id === id) ?? null) })));
    if (!q) return { error: NO_SUCH_QUESTION };
    const records = q.rootJobId ? ((await delegate.loadRecords?.()) ?? null) : null;
    if (!(await isFromConversation(q, caller, records))) return { error: NOT_YOURS };
    if (q.box) return { error: BOX_CARD };
    return { q };
  }

  /** `fn(card)` (synchronous, under the store mutex) on a card `caller` may act on: what it results in, or `{ error }`. */
  async function onOwnCard(caller, id, fn) {
    try {
      const found = await cardOf(caller, id);
      if (found.error) return found;
      return await mutate((list) => fn(list.find((x) => x.id === id)));
    } catch (e) {
      return { error: errorText(e) };
    }
  }

  /**
   * Take a card down because it stopped mattering. A task whose card its chat takes down is told once, by a steer, that no answer is coming.
   * @returns {Promise<{ok: true, question: object, warning?: string} | {ok: false, error: string}>}
   */
  async function takeDown(caller, id, { reason, note, replacedBy } = {}) {
    if (!Object.hasOwn(WITHDRAW_REASONS, reason)) return { ok: false, error: `reason is one of ${Object.keys(WITHDRAW_REASONS).join(", ")}` };
    const out = await onOwnCard(caller, id, (q) => {
      if (!q) return { write: false, result: { error: NO_SUCH_QUESTION } };
      if (q.withdrawn) return { write: false, result: { unchanged: wire(q) } };
      if (q.delivering || (q.state === "answered" && q.delivery === "continue-pending")) return { write: false, result: { error: ON_ITS_WAY } };
      if (q.state !== "open") return { write: false, result: { error: `That question is already ${q.state}.` } };
      lapseAsWithdrawn(q, { by: caller, reason, note, replacedBy });
      return { write: true, result: { question: wire(q), target: structuredClone(q) } };
    });
    if (out.error) return { ok: false, error: out.error };
    if (out.unchanged) return { ok: true, question: out.unchanged };
    hint(out.question);
    const warning = out.target.rootJobId && caller !== out.target.sessionID ? await tellNoAnswer(out.target) : null;
    return { ok: true, question: out.question, ...(warning ? { warning } : {}) };
  }

  function lapseAsWithdrawn(q, { by, reason, note, replacedBy }) {
    q.state = "lapsed";
    q.lapsedAt = now();
    q.error = WITHDRAWN;
    const said = oneLine(note);
    q.withdrawn = { by, reason, ...(said ? { note: cut(said, 200) } : {}), at: now(), ...(replacedBy ? { replacedBy: cut(oneLine(replacedBy), 40) } : {}) };
  }

  /** The one steer a running task gets when its chat takes its card down. The sentence, or null when it went through. */
  async function tellNoAnswer(q) {
    const why = [WITHDRAW_REASONS[q.withdrawn.reason], q.withdrawn.note].filter(Boolean).join(": ");
    const text = `${q.questions.map((x) => `Your question "${cut(oneLine(x.question), 300)}" was withdrawn (${why}).`).join("\n")} No answer is coming. This is not an answer and not approval: don't act as if the user agreed; do what doesn't need it and say what is left.`;
    try {
      const sent = await deliver(q, { text, parentText: `Your subagent “${oneLine(q.owner?.title)}”: ${text}`, messageID: mintMessageId(), steerOnly: true, origin: "settled" });
      return sent.failed ? `The card was taken down, but its task couldn't be told: ${sent.error}` : null;
    } catch (e) {
      return `The card was taken down, but its task couldn't be told: ${errorText(e)}`;
    }
  }

  /** Put a withdrawn card back (same id), for 7 days after it was taken down. */
  async function putBack(caller, id) {
    const out = await onOwnCard(caller, id, (q) => {
      if (!q?.withdrawn || q.state !== "lapsed" || now() - q.lapsedAt > KEEP_MS) return { write: false, result: { error: NOT_WITHDRAWN } };
      revive(q);
      return { write: true, result: { question: wire(q), target: structuredClone(q) } };
    });
    if (out.error) return { ok: false, error: out.error };
    context?.raiseQuestion(out.target);
    hint(out.question);
    return { ok: true, question: out.question };
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // clearing on facts: the task's item was dropped or merged, or the user stopped the task → the card is withdrawn; its item is done, or an item a
  // chat's question names closed → the chat is only asked. One note per card and item, ever (`notices`, kept on the card): it also keeps a restored
  // card from being cleared again. Notes for one chat go out in one message.
  // ---------------------------------------------------------------------------------------------------------------------

  const clearable = (q) => q.state === "open" && !q.box && !q.delivering;
  const quoted = (q) => `"${cut(oneLine(q.questions?.[0]?.question), 200)}" (${q.id})`;
  const named = (q) => [...new Set((q.questions ?? []).flatMap((x) => [...String(x.question ?? "").matchAll(/(?<![\w/&])#(\d+)\b/g)].map((m) => Number(m[1]))))];

  /** What the tracker's facts say about one open card: `[{ key, line, reason? }]` (`reason`: it is withdrawn). */
  async function obsolete(q) {
    const found = [];
    const closedSince = (i) => !!i && (i.state === "done" || i.state === "dropped") && i.closedAt > q.askedAt;
    if (q.item) {
      const i = await itemFacts({ itemId: q.item.id });
      if (closedSince(i) && i.state === "dropped") {
        const why = i.mergedInto ? `#${i.number} was merged into #${i.mergedInto}` : `#${i.number} was dropped`;
        found.push({ key: `item:${i.id}`, reason: i.mergedInto ? "item_merged" : "item_dropped", line: `Cleared ${quoted(q)}: ${why}.` });
      } else if (closedSince(i)) found.push({ key: `item:${i.id}`, line: `#${i.number} is done. Is ${quoted(q)} still needed? If not, withdraw it.` });
    } else if (!q.rootJobId && q.project) {
      for (const number of named(q)) {
        const i = await itemFacts({ project: q.project, number });
        if (closedSince(i)) found.push({ key: `item:${i.id}`, line: `#${i.number} is ${i.state}. Is ${quoted(q)} still needed? If not, withdraw it.` });
      }
    }
    return found.filter((f) => !q.notices?.[f.key]);
  }

  async function clearPass() {
    const open = (await readLoose()).filter(clearable);
    if (itemFacts && open.length > 0) {
      let records = null;
      try {
        records = (await delegate.loadRecords?.()) ?? null;
      } catch (e) {
        log.warn?.(`[task-questions] couldn't read the tasks: ${errorText(e)}`);
      }
      for (const q of open) {
        try {
          // the item the task was started for, kept on the card: the task's record is pruned within hours
          const item = q.item ?? (q.rootJobId && records ? newestRound(records, q.rootJobId)?.item : null);
          const facts = await obsolete({ ...q, ...(item ? { item: { id: item.id } } : {}) });
          if (facts.length === 0 && !(item && !q.item)) continue;
          const changed = await mutate((list) => {
            const x = list.find((y) => y.id === q.id);
            if (!x || !clearable(x)) return { write: false, result: null };
            if (item) x.item = { id: item.id };
            for (const f of facts) {
              x.notices = { ...x.notices, [f.key]: { line: f.line, messageID: null, sentAt: null } };
              if (f.reason && x.state === "open") lapseAsWithdrawn(x, { by: "manta", reason: f.reason });
            }
            return { write: true, result: wire(x) };
          });
          if (changed && changed.state !== "open") hint(changed);
        } catch (e) {
          log.warn?.(`[task-questions] couldn't check ${q.id} against the tracker (the next pass tries again): ${errorText(e)}`);
        }
      }
    }
    await sendNotes();
  }

  async function sendNotes() {
    if (!post || !sessions) return;
    const waiting = (await readLoose()).filter((q) => unsent(q).length > 0).sort((a, b) => a.askedAt - b.askedAt);
    if (waiting.length === 0) return;
    let records = null;
    try {
      records = (await delegate.loadRecords?.()) ?? null;
    } catch (e) {
      log.warn?.(`[task-questions] couldn't read the tasks: ${errorText(e)}`);
      return; // (a task card's chat can't be told apart from a replaced one: later)
    }
    const bundles = new Map(); // `${chat} ${messageID ?? "new"}` → the notes of one message
    for (const q of waiting) {
      try {
        const chat = await cardChat(q, records); // (null: none yet, try again later)
        if (!chat) continue;
        const gone = (await sessions.exists?.(chat)) === false;
        for (const [key, n] of unsent(q)) {
          const at = `${chat} ${n.messageID ?? "new"}`;
          const bundle = bundles.get(at) ?? { chat, gone, messageID: n.messageID ?? mintMessageId(), notes: [] };
          bundle.notes.push({ id: q.id, key, line: n.line, cleared: !!q.withdrawn });
          bundles.set(at, bundle);
        }
      } catch (e) {
        log.warn?.(`[task-questions] couldn't find a chat for the note on ${q.id} (the next pass tries again): ${errorText(e)}`);
      }
    }
    for (const bundle of bundles.values()) {
      const mark = (sentAt) =>
        mutate((list) => {
          for (const note of bundle.notes) {
            const n = list.find((x) => x.id === note.id)?.notices?.[note.key];
            if (n) Object.assign(n, { messageID: bundle.messageID, sentAt });
          }
          return { write: true, result: null };
        });
      try {
        // the message id is stored before the send: a retry is the same message
        await mark(null);
        if (!bundle.gone) {
          const text = [NOTE_HEAD, ...bundle.notes.map((n) => `- ${n.line}`), ...(bundle.notes.some((n) => n.cleared) ? [NOTE_FOOT] : [])].join("\n");
          await post(bundle.chat, text, bundle.messageID);
        }
        await mark(now());
      } catch (e) {
        log.warn?.(`[task-questions] couldn't send a note to ${bundle.chat} (the next pass tries again): ${errorText(e)}`);
      }
    }
  }

  // one pass at a time (the tracker pokes this on every change): a call during a pass asks for one more
  let clearing = null;
  let again = false;
  function clearObsolete() {
    again = true;
    clearing ??= (async () => {
      try {
        while (again) {
          again = false;
          await clearPass();
        }
      } finally {
        clearing = null;
      }
    })();
    return clearing;
  }

  /**
   * The user's own stop of a task (`stop` does it): when it went through, the task's waiting cards are cleared and its chat gets one line.
   * The task's root is read before the stop, which takes a queued round's record away. Returns what `stop` returned.
   */
  async function userStop(jobId, stop) {
    let rootJobId = null;
    try {
      const job = ((await delegate.loadRecords?.()) ?? []).find((r) => r.id === jobId);
      rootJobId = job ? rootOf(job) : null;
    } catch (e) {
      log.warn?.(`[task-questions] couldn't read the tasks, so the questions of ${jobId} stay: ${errorText(e)}`);
    }
    const result = await stop();
    if (!result?.ok || !rootJobId) return result;
    try {
      const cleared = await mutate((list) => {
        const hit = [];
        for (const q of list.filter((x) => x.rootJobId === rootJobId && clearable(x))) {
          q.notices = { ...q.notices, [`stop:${jobId}`]: { line: `Cleared ${quoted(q)}: its task was stopped.`, messageID: null, sentAt: null } };
          lapseAsWithdrawn(q, { by: "manta", reason: "task_stopped" });
          hit.push(wire(q));
        }
        return { write: hit.length > 0, result: hit };
      });
      for (const q of cleared) hint(q);
      await clearObsolete();
    } catch (e) {
      // the task is stopped; its card stays in front of the user, who can dismiss it
      log.warn?.(`[task-questions] couldn't clear the questions of the stopped task ${jobId}: ${errorText(e)}`);
    }
    return result;
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // answer / dismiss
  // ---------------------------------------------------------------------------------------------------------------------

  const clean = (answers, questions) => {
    if (!Array.isArray(answers) || answers.length !== questions.length) return null;
    const out = [];
    for (const a of answers) {
      if (!Array.isArray(a)) return null;
      const picked = a.map((x) => oneLine(x)).filter(Boolean);
      if (picked.length === 0) return null;
      out.push(picked);
    }
    return out;
  };

  // deliveries of answers this process has taken in and not finished: message id → { at, run, waits }. The sweep leaves their claims alone while they run.
  // `waits`: its sender hears nothing before the outcome (the answer goes into a chat a handoff was switching), so neither does the same answer pressed again.
  const inflight = new Map();

  /** Does an answer to this question go to a chat that a handoff is switching right now? */
  const intoSwitchingChat = (q) => ownerKind(q) !== "job" && [q.sessionID, q.owner?.parentSessionID].some((sid) => sid && sessions?.isSwitching?.(sid));

  /**
   * The user's answer: claim → respond → deliver → record (send-responsiveness spec §4.2).
   * The claim (`delivering`, the answer and the message id, written to the store) is the durable record of the intent: the box answers as soon as it is
   * written and delivers afterwards, in the same order as before: deliver (no lock held) → record the outcome → hint → milestone. A delivery that
   * fails puts the question back to open with the reason; one a restart cut short is settled by the sweep from the session. The same answer pressed
   * again while it is being sent (or after it was sent) is `unchanged`, never an error.
   * `fromMessage`: the id of the user's typed message this answer was taken from (`answerRecommended`), kept with it.
   * @returns {Promise<{ok: true, sending?: true, question: object, done?: Promise<object>} | {ok: false, error: string, question?: object}>}
   *   `done` (with `sending`, and on the same answer pressed again while it is still being sent) settles with the outcome the delivery had, `{ok, question}` or `{ok: false, error}`; it never rejects.
   */
  async function answer(id, answers, { via, confirmed, fromMessage } = {}) {
    // a spoken answer the person hasn't confirmed may only go where the settings don't ask first (read before the claim, so a refusal writes nothing)
    const spoken = unconfirmedVoice({ via, confirmed });
    // one heard in a call goes through its own lock, which `confirmed` doesn't open
    const call = via === VOICE_CALL;
    const settings = spoken || call ? await readPolicy() : null;
    let claim;
    try {
      claim = await mutate((list) => {
        const q = list.find((x) => x.id === id);
        if (!q) return { write: false, result: { refusal: NO_SUCH_QUESTION } };
        if (q.state === "answered") return { write: false, result: { unchanged: wire(q) } };
        // (a card an agent took down can still be answered from a screen that shows it: the user's answer outranks the withdrawal)
        const closed = q.state === "lapsed" && q.withdrawn ? null : closedReason(q);
        if (closed !== null) return { write: false, result: { refusal: closed, q: wire(q) } };
        const picked = clean(answers, q.questions);
        // the same answer again while it is being sent (a second press, a second window, a retry after a lost response): nothing more to do
        if (q.delivering && q.answer && picked && JSON.stringify(picked) === JSON.stringify(q.answer)) return { write: false, result: { unchanged: wire(q), sendingAs: q.delivering.messageID, target: structuredClone(q) } };
        if (q.delivering) return { write: false, result: { refusal: ALREADY_SENDING, q: wire(q) } };
        if (!picked) return { write: false, result: { refusal: NEEDS_ANSWER, q: wire(q) } };
        const needsTap = call
          ? spokenPick({ act: actFor(q, settings), question: q, picked, settings }).tap
          : spoken && !(picked.length === 1 && picked[0].length === 1 && voiceCovers(actFor(q, settings), picked[0][0]));
        if (needsTap) return { write: false, result: { refusal: CONFIRM_REQUIRED.error, code: CONFIRM_REQUIRED.code, q: wire(q) } };
        const messageID = mintMessageId();
        const text = answerText(q.questions, picked, { fromTask: q.fromTask });
        if (q.withdrawn) revive(q);
        q.delivering = { messageID, at: now() };
        q.answer = picked;
        q.sent = { messageID, text };
        if (fromMessage) q.answeredFrom = fromMessage;
        else delete q.answeredFrom;
        return { write: true, result: { messageID, text, parentText: subagentAnswerText(q.owner?.title, q.questions, picked), rootJobId: q.rootJobId, target: structuredClone(q) } };
      });
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
    if (claim.unchanged) {
      const first = inflight.get(claim.sendingAs); // the same answer is still being sent: its outcome is this one's too
      const run = first?.run;
      if (first?.waits || (claim.sendingAs && intoSwitchingChat(claim.target))) return run ?? { ok: false, error: ALREADY_SENDING, question: claim.unchanged };
      return { ok: true, question: claim.unchanged, ...(run ? { done: run } : {}) };
    }
    if (claim.refusal) return { ok: false, error: claim.refusal, ...(claim.code ? { code: claim.code } : {}), ...(claim.q ? { question: claim.q } : {}) };

    // the claim is stored: the user hears of it now, the delivery follows the response. (Other windows are told too: the card leaves them while it is sent.)
    const sending = wire(claim.target);
    hint(sending);
    const run = new Promise((resolve) => {
      defer(() => {
        deliverClaimed(id, claim).then(resolve, (e) => {
          // (deliverClaimed answers its own failures; this is a bug in it, and must not be silent)
          log.warn?.(`[task-questions] delivering the answer to ${id} failed unexpectedly: ${errorText(e)}`);
          resolve({ ok: false, error: errorText(e) });
        });
      });
    });
    const waits = intoSwitchingChat(claim.target);
    inflight.set(claim.messageID, { at: now(), run, waits });
    run.finally(() => inflight.delete(claim.messageID));
    // a chat a handoff is switching keeps the message in its journal: success is said only once it is there, so a restart can't lose it
    if (waits) return run;
    return { ok: true, sending: true, question: sending, done: run };
  }

  /**
   * The user typed "take your recommendation" (asks spec §3.2): the card gets its recommended option of every question, through the same
   * path as a press. A card the box put up opens a lock (a merge, a setting), so only a press answers it.
   * @returns {Promise<{ok: true, question: object} | {ok: false, error: string}>}  the outcome of the delivery
   */
  async function answerRecommended(id, messageID) {
    const q = await mutate((list) => ({ write: false, result: structuredClone(list.find((x) => x.id === id) ?? null) }));
    if (!q) return { ok: false, error: NO_SUCH_QUESTION };
    if (q.box) return { ok: false, error: "This one needs a press on the card" };
    const picks = q.questions.map((x) => (x.options ?? []).filter((o) => /\(recommended\)\s*$/i.test(o.label)).map((o) => o.label));
    if (picks.some((p) => p.length !== 1)) return { ok: false, error: "That question has no recommended option" };
    const res = await answer(id, picks, { fromMessage: messageID });
    const out = res.done ? await res.done : res;
    // a press got there first: what was sent is not this message's doing
    if (out.ok && out.question?.answeredFrom !== messageID) return { ok: false, error: "That question is already answered" };
    return out;
  }

  /** Every answer this process is still delivering has finished (only tests wait on it: the shutdown flush, shutdownFlush.mjs, doesn't, so a restart cuts a delivery short and the next boot's sweep settles its claim). */
  const idle = async () => {
    while (inflight.size > 0) await Promise.all([...inflight.values()].map((x) => x.run));
  };

  /** The delivery of a claimed answer, no lock held: deliver, record the outcome, hint, milestone. Never throws for a failed delivery or an unwritable store. */
  async function deliverClaimed(id, claim) {
    let sent;
    try {
      sent = await deliver(claim.target, { text: claim.text, parentText: claim.parentText, messageID: claim.messageID });
    } catch (e) {
      sent = { failed: true, error: `Couldn't send your answer: ${errorText(e)}` };
    }
    const failed = sent.failed;
    const error = failed ? sent.error : null;

    let recorded;
    try {
      recorded = await mutate((list) => {
        const q = list.find((x) => x.id === id);
        if (!q) return { write: false, result: null };
        // (a sweep may have cleared a claim it judged lost while this was still in flight; the send itself decides the outcome)
        if (q.state !== "open" || (q.delivering && q.delivering.messageID !== claim.messageID)) return { write: false, result: wire(q) };
        q.delivering = null;
        if (failed) {
          q.error = error;
          q.answer = null;
          delete q.sent;
          delete q.answeredFrom;
        } else {
          q.state = "answered";
          q.answeredAt = now();
          q.delivery = sent.delivery;
          q.error = null;
        }
        return { write: true, result: wire(q) };
      });
    } catch (e) {
      // the message may already have been sent: the claim stays, and the sweep settles it from the session (answered if the asker holds it, else open again with the reason)
      const text = failed ? error : `Your answer was sent, but couldn't be recorded: ${errorText(e)}`;
      log.warn?.(`[task-questions] ${id}: ${text}`);
      return { ok: false, error: text };
    }
    if (recorded) hint(recorded);
    if (failed) return { ok: false, error, ...(recorded ? { question: recorded } : {}) };
    if (claim.rootJobId) await milestone(claim.rootJobId, `You answered: ${shortAnswer(recorded?.answer)}`);
    return { ok: true, question: recorded };
  }

  /**
   * Dismiss a question: it is marked dismissed, and a running task is told (a steer only: a finished task is left as is).
   * @returns {Promise<{ok: true, question: object, warning?: string} | {ok: false, error: string}>}
   */
  async function dismiss(id) {
    let out;
    try {
      out = await mutate((list) => {
        const q = list.find((x) => x.id === id);
        if (!q) return { write: false, result: { refusal: NO_SUCH_QUESTION } };
        if (q.state === "settled") return { write: false, result: { refusal: SETTLED_ALREADY(q.settled?.why) } };
        if (q.state === "lapsed" && !q.withdrawn) return { write: false, result: { refusal: q.error ?? "That question can't be answered any more." } };
        if (q.delivering) return { write: false, result: { refusal: ALREADY_SENDING } };
        if (q.state === "answered" || q.state === "dismissed") return { write: false, result: { unchanged: wire(q) } };
        if (q.withdrawn) revive(q);
        q.state = "dismissed";
        q.error = null;
        return { write: true, result: { question: wire(q), target: structuredClone(q), questions: q.questions } };
      });
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
    if (out.unchanged) return { ok: true, question: out.unchanged };
    if (out.refusal) return { ok: false, error: out.refusal };
    hint(out.question);
    let warning;
    try {
      // a task is told by a steer only (a finished one is left as is); a chat hears of it as a message, a subagent's parent too once it has ended
      const sent = await deliver(out.target, {
        text: out.questions.map((q) => dismissText(q, { fromTask: out.target.fromTask })).join("\n"),
        parentText: out.questions.map((q) => subagentDismissText(out.target.owner?.title, q)).join("\n"),
        messageID: mintMessageId(),
        steerOnly: ownerKind(out.target) === "job",
        dismissed: true,
      });
      if (sent.failed && !/no longer exists/.test(sent.error)) warning = sent.error;
    } catch (e) {
      warning = `Couldn't tell the asker: ${errorText(e)}`;
    }
    return { ok: true, question: out.question, ...(warning ? { warning } : {}) };
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // settled by Manta (spec 2026-12-15 §5.5): the user's settings already allow the action, so the asking session is told to go ahead
  // ---------------------------------------------------------------------------------------------------------------------

  /**
   * Manta settled this open question under the user's settings: the asker gets the pinned "settled" message in place of an answer, then the
   * record turns `settled` (no Needs you card). A refused delivery leaves the question open, untouched, for the user.
   * @param {string} id
   * @param {{ option: string, kind: string, level: "auto" | "tell" | "tracker", why: string }} decision
   * @returns {Promise<{ok: true, question: object} | {ok: false, error: string}>}
   */
  async function settle(id, { option, kind, level, why }) {
    let claim;
    try {
      claim = await mutate((list) => {
        const q = list.find((x) => x.id === id);
        // (a card the box put up is the user's to answer: that is why it asked)
        if (!q || q.box || q.state !== "open" || q.delivering) return { write: false, result: { refusal: NO_SUCH_QUESTION } };
        const messageID = mintMessageId();
        q.delivering = { messageID, at: now() };
        return { write: true, result: { messageID, target: structuredClone(q) } };
      });
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
    if (claim.refusal) return { ok: false, error: claim.refusal };
    const text = settledText({ kind, level, option });
    const sent = await deliver(claim.target, { text, parentText: `Your subagent “${oneLine(claim.target.owner?.title)}” asked a question. ${text}`, messageID: claim.messageID, origin: "settled" });
    let recorded;
    try {
      recorded = await mutate((list) => {
        const q = list.find((x) => x.id === id);
        if (!q || q.delivering?.messageID !== claim.messageID) return { write: false, result: null };
        q.delivering = null;
        if (!sent.failed) {
          q.state = "settled";
          q.answeredAt = now();
          q.delivery = sent.delivery;
          q.settled = { by: "manta", choice: option, kind, level, why: cut(oneLine(why), 200), at: now() };
        } else q.error = null; // still the user's: nothing to show
        return { write: true, result: wire(q) };
      });
    } catch (e) {
      return { ok: false, error: sent.failed ? sent.error : `Settled and sent, but couldn't be recorded: ${errorText(e)}` };
    }
    if (recorded) hint(recorded);
    return sent.failed ? { ok: false, error: sent.error } : { ok: true, question: recorded };
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // reads
  // ---------------------------------------------------------------------------------------------------------------------

  /** The questions waiting for the user, newest first: one chat's (`sessionID`), or every chat's. */
  async function listOpen({ sessionID, strict = false } = {}) {
    // (a question whose answer is being sent has left the user's list: it comes back, with the reason, if the delivery fails)
    // `strict`: a store or jobs list that can't be read throws, instead of looking like "nothing is waiting"
    const all = strict ? await readShared() : await readLoose();
    const open = all.filter((q) => q.state === "open" && !q.delivering);
    if (open.length === 0) return [];
    // a handoff re-points the task's records to the successor chat, not the questions: ask the task where it lives now
    let records = null;
    try {
      records = (await delegate.loadRecords?.()) ?? null;
    } catch (e) {
      if (strict) throw e;
      records = null;
    }
    // (a chat that was handed off lives on in its successor: its questions show there)
    const live = await liveEnds(open.filter((q) => !q.rootJobId).map((q) => q.parentSessionID));
    const settings = await readPolicy();
    const out = open.map((q) => {
      const act = actFor(q, settings);
      if (!q.rootJobId) return { ...wire(live.has(q.parentSessionID) ? { ...q, parentSessionID: live.get(q.parentSessionID) } : q), act };
      const round = records ? newestRound(records, q.rootJobId) : null;
      return { ...wire(round?.parentSessionID ? { ...q, parentSessionID: round.parentSessionID } : q), act };
    });
    if (sessionID === undefined) return out.sort((a, b) => b.askedAt - a.askedAt);
    // an ask's conversations also list its cards, the main one under the ask's title: the same stored question, so one answer settles it
    const asks = (await askQuestions?.shownIn(sessionID)) ?? new Map();
    return out
      .flatMap((q) => {
        if (q.parentSessionID === sessionID) return [q];
        const as = asks.get(q.id);
        return as ? [{ ...q, parentSessionID: sessionID, ...(as.title ? { agentName: as.title } : {}) }] : [];
      })
      .sort((a, b) => b.askedAt - a.askedAt);
  }

  /**
   * The cards a conversation has waiting right now, oldest first: its own and its tasks', or (a task's own session) the ones it asked. What a handoff
   * tells the successor. Throws when they can't be read.
   */
  async function openFor(sessionID) {
    const open = await listOpen({ strict: true });
    const asked = await liveEnds(open.map((q) => q.sessionID));
    return open.filter((q) => q.parentSessionID === sessionID || (asked.get(q.sessionID) ?? q.sessionID) === sessionID).sort((a, b) => a.askedAt - b.askedAt);
  }

  /** The conversations a question of which still waits for the user or for its answer to arrive. Throws when the store is unreadable. */
  async function owedSessions() {
    const list = await readStore({ strict: true });
    return list.filter(isLive).flatMap((q) => [q.sessionID, q.parentSessionID]).filter(Boolean);
  }

  /**
   * What became of one question, in any state (`agents:question-get`): `closed` says why it takes no answer any more. Read strictly and writes
   * nothing: a store that can't be read throws, so it never looks like "no such question".
   */
  async function read(id) {
    const q = structuredClone((await readShared()).find((x) => x.id === id) ?? null);
    return q ? { question: wire(q), closed: closedReason(q) } : { question: null, closed: null };
  }

  /** The forms of stored questions whose placeholder reply is still owed: they are still pending in opencode, and already listed as stored questions (Needs you shows each once). */
  /** One stored question as it leaves the box (the context writer reads it), or null when there is none by that id. */
  async function get(id) {
    const q = (await readLoose()).find((x) => x.id === id);
    return q ? wire(q) : null;
  }

  async function pendingReplyFormIds() {
    return (await readLoose()).filter((q) => q.pendingReply && q.formID).map((q) => q.formID);
  }

  /** What `listOpen` doesn't carry (legacyQuestions.mjs): which cards the box itself put up, and the forms of the open questions. */
  async function listFacts({ strict = false } = {}) {
    const list = strict ? await readShared() : await readLoose();
    return { boxIds: new Set(list.filter((q) => q.box).map((q) => q.id)), formIds: new Set(list.filter((q) => q.state === "open" && q.formID).map((q) => q.formID)) };
  }

  /** Has this form got a stored question (in any state)? One the box already took in, or gave up on, is not captured again by the capture sweep. */
  async function hasForm(formID) {
    return (await readLoose()).some((q) => q.formID === formID);
  }

  /** Is anything of this task still unresolved — waiting, being delivered, or answered but not yet sent? (open proposals never release meanwhile) */
  const hasOpen = (rootJobId) => primeSync().some((q) => q.rootJobId === rootJobId && isLive(q));

  /** What each unresolved card is about, for the tracker's closing pass: its task's item and jobs, or the items a chat's card names. Throws when the cards can't be read. */
  async function openCardRefs() {
    const list = await mutate((all) => ({ write: false, result: [...all] }));
    return list.filter(isLive).map((q) => ({ itemId: q.item?.id ?? null, jobId: q.jobId || null, rootJobId: q.rootJobId || null, project: q.project ?? null, numbers: q.rootJobId ? [] : named(q) }));
  }
  /** How many questions of this task are waiting for the user (a card each: the same ones `listOpen` lists, so an answer being sent is not counted). */
  const openCountFor = (rootJobId) => primeSync().filter((q) => q.rootJobId === rootJobId && q.state === "open" && !q.delivering).length;

  /** Was a card of this task taken down unanswered? (what the task holds for the user's approval stays held) */
  const hasWithdrawn = (rootJobId) => primeSync().some((q) => q.rootJobId === rootJobId && !!q.withdrawn);

  /**
   * The questions of this task still waiting for the user's answer — the first question of each card — as the result of a round that ended
   * meanwhile says it ("Waiting for the user's answer to: …"). Synchronous: the delegate reads it while it writes the round's terminal state.
   */
  const waitingFor = (rootJobId) =>
    primeSync()
      .filter((q) => q.rootJobId === rootJobId && q.state === "open" && Array.isArray(q.questions) && q.questions[0])
      .sort((a, b) => a.askedAt - b.askedAt)
      .map((q) => structuredClone(q.questions[0]));

  // ---------------------------------------------------------------------------------------------------------------------
  // the ending gate's side (delegate.mjs runs the gate itself, under the session lock)
  // ---------------------------------------------------------------------------------------------------------------------

  /** The answers of a task that were steered into its turn and may still sit unconsumed in its inbox: `[{id, messageID, text}]`. Throws when the store is unreadable. */
  async function pendingSteer(rootJobId) {
    const list = await mutate((l) => ({ write: false, result: l.map((q) => structuredClone(q)) }));
    return list
      .filter((q) => q.rootJobId === rootJobId && q.sent && ((q.state === "answered" && q.delivery === "steer") || (q.state === "open" && q.delivering)))
      .map((q) => ({ id: q.id, messageID: q.sent.messageID, text: q.sent.text }));
  }

  /** The steered answers `ids` were taken back out of the inbox: they are to be sent with a continuation instead. */
  async function markContinuePending(rootJobId, ids) {
    const wanted = new Set(ids);
    if (wanted.size === 0) return;
    const changed = await mutate((list) => {
      const hit = [];
      for (const q of list) {
        if (q.rootJobId !== rootJobId || !wanted.has(q.id)) continue;
        q.state = "answered";
        q.answeredAt = q.answeredAt ?? now();
        q.delivery = "continue-pending";
        q.delivering = null;
        q.error = null;
        hit.push(wire(q));
      }
      return { write: hit.length > 0, result: hit };
    });
    for (const q of changed) hint(q);
  }

  /** Does this task hold an answer that is waiting for its round to end? Throws when the store is unreadable. */
  async function hasContinuePending(rootJobId) {
    const list = await mutate((l) => ({ write: false, result: l.map((q) => structuredClone(q)) }));
    return list.some((q) => q.rootJobId === rootJobId && q.state === "answered" && q.delivery === "continue-pending");
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // a round ended with answers waiting
  // ---------------------------------------------------------------------------------------------------------------------

  /**
   * The round `job` ended (its record says "deferred"): every continue-pending answer of its task goes out in ONE continuation.
   * @returns {Promise<{continued: boolean, error?: string}>} `continued:true`: the answers are on their way in a new round (the caller then
   *   posts no result and skips the cleanup); `false` with `error`: the answers are open again; `false` without: nothing to send, or it will be sent later.
   */
  async function onRoundSettled(job) {
    const rootJobId = rootOf(job);
    let claim;
    try {
      claim = await mutate((list) => {
        const mine = list.filter((q) => q.rootJobId === rootJobId && q.state === "answered" && q.delivery === "continue-pending" && !q.delivering);
        if (mine.length === 0) return { write: false, result: null };
        const messageID = mintMessageId();
        const text = mine.map((q) => answerText(q.questions, q.answer)).join("\n\n");
        for (const q of mine) {
          q.delivering = { messageID, at: now() };
          q.sent = { messageID, text };
        }
        return { write: true, result: { ids: mine.map((q) => q.id), messageID, text } };
      });
    } catch (e) {
      log.warn?.(`[task-questions] ${errorText(e)}`);
      return { continued: false, error: errorText(e) };
    }
    if (!claim) return { continued: false };

    const sent = await sendToTask(rootJobId, claim.text, claim.messageID, { kept: true });
    const failed = sent.failed;
    const error = failed ? sent.error : null;
    let changed = [];
    try {
      changed = await mutate((list) => {
        const hit = [];
        for (const q of list) {
          if (!claim.ids.includes(q.id) || q.delivering?.messageID !== claim.messageID) continue;
          q.delivering = null;
          if (failed) {
            // the answers go back to the user, with the reason
            q.state = "open";
            q.answeredAt = null;
            q.delivery = null;
            q.error = error;
            delete q.sent;
          } else {
            q.delivery = sent.delivery;
          }
          hit.push(wire(q));
        }
        return { write: hit.length > 0, result: hit };
      });
    } catch (e) {
      log.warn?.(`[task-questions] couldn't record the continuation of ${rootJobId} (the sweep will): ${errorText(e)}`);
    }
    for (const q of changed) hint(q);
    if (failed) return { continued: false, error };
    return { continued: sent.delivery === "continue" || sent.delivery === "steer" };
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // sweep (boot and every 60 s)
  // ---------------------------------------------------------------------------------------------------------------------

  /**
   * Settle what a crash or a lost response left behind, and retire what nothing can answer any more:
   *  - a claim (an answer being delivered) with no outcome, older than the grace: the child holds the message → answered (steer); a newer round
   *    was created with that message id → answered (continue); neither → the claim is cleared (the question stays as it was; the user can press again);
   *  - a capture whose reply never happened: the reply is tried again; the form is gone (answered, aborted with its turn) → the question stays open;
   *    still unanswered after 15 minutes of trying → failed (Needs you then lists the pending form itself);
   *  - an answer waiting for a finished task that isn't being deferred → sent now;
   *  - an open question whose task has no record at all any more (the delegate prunes finished tasks within hours) → moved to the chat that
   *    started the task (the hidden tracker conversation: the project's stand-in chat), so the answer still has somewhere to go; with that chat
   *    gone too → lapsed (never shown, never answerable), and with no stand-in yet, or a chat that can't be checked, it waits for the next pass.
   *    A question that has waited 7 days lapses. A task that still exists keeps its question: answering it continues the task. A jobs store
   *    that can't be read proves nothing, so only the age limit applies then. A question stored after this pass read the store is left to the
   *    next pass, and one being answered or already answered is never touched.
   */
  async function sweep() {
    const t = now();
    const list = await readLoose();
    if (list.length === 0) return;
    let records = null;
    try {
      records = (await delegate.loadRecords?.()) ?? null;
    } catch {
      records = null;
    }

    // 1. stale claims
    for (const q of list.filter((x) => x.delivering && t - x.delivering.at > CLAIM_GRACE_MS)) {
      const messageID = q.delivering.messageID;
      // this process is still delivering it: the delivery decides (a restart cut the others short: their claims are judged below)
      const live = inflight.get(messageID);
      if (live && t - live.at <= INFLIGHT_MAX_MS) continue;
      let found = null;
      if (records?.some((r) => r?.launch?.messageId === messageID && r.launch?.continuation)) found = "continue";
      else {
        // where the message may be: the asking session, and (a subagent that had ended) its parent
        const where = [q.childSessionID ?? q.sessionID, ...(ownerKind(q) === "subagent" ? [q.owner?.parentSessionID] : [])].filter(Boolean);
        let unknown = false;
        for (const sid of where) {
          try {
            const read = oc.readMessageStrict ? await oc.readMessageStrict(sid, messageID) : { state: "unknown" };
            if (read?.state === "found") {
              found = ownerKind(q) === "job" || sid === where[0] ? "steer" : "send";
              break;
            }
            if (read?.state !== "missing") unknown = true; // unknown proves nothing
          } catch {
            unknown = true;
          }
        }
        if (!found && unknown) continue;
      }
      try {
        const changed = await mutate((l) => {
          const x = l.find((y) => y.id === q.id);
          if (!x || x.delivering?.messageID !== messageID) return { write: false, result: null };
          x.delivering = null;
          if (found) {
            x.state = "answered";
            x.answeredAt = x.answeredAt ?? now();
            x.delivery = found;
            x.error = null;
          } else if (x.state === "open") {
            // an answer the user was told was taken in is not lost silently: the question is theirs again, with the reason
            if (x.answer) x.error = ANSWER_LOST;
            delete x.sent;
            x.answer = null;
          }
          return { write: true, result: wire(x) };
        });
        if (changed) hint(changed);
      } catch (e) {
        log.warn?.(`[task-questions] sweep: ${errorText(e)}`);
      }
    }

    // 2. captures whose reply is still owed: it is retried now (the timers cover the first two minutes; this covers a restart and what is left after them)
    for (const q of list.filter((x) => x.pendingReply && x.state !== "failed" && (x.state !== "lapsed" || x.withdrawn) && t - x.askedAt > REPLY_GRACE_MS && !retrying.has(x.formID))) {
      try {
        const outcome = await attemptReply({ formID: q.formID, sessionId: q.sessionID ?? q.childSessionID, fields: q.fieldCount ?? q.questions.length, recId: q.id, since: q.askedAt });
        if (outcome === "done") replyTries.delete(q.formID);
      } catch (e) {
        log.warn?.(`[task-questions] sweep: ${errorText(e)}`);
      }
    }

    // 3. answers waiting for a task that has already finished (a deferred round is the engine's: it calls onRoundSettled itself)
    if (records) {
      const roots = new Set(list.filter((q) => q.state === "answered" && q.delivery === "continue-pending" && !q.delivering).map((q) => q.rootJobId));
      for (const rootJobId of roots) {
        const round = newestRound(records, rootJobId);
        if (!round || !isTerminal(round) || round.completionDelivery === "deferred" || round.completionDelivery === "pending") continue;
        await onRoundSettled(round);
      }
    }

    // 4. cards the tracker's facts have made obsolete, and notes still owed (before 5: it needs the tasks' records)
    await clearObsolete();

    // 5. questions nothing can answer any more
    await retireUnanswerable(new Set(list.map((q) => q.id)));
  }

  async function retireUnanswerable(seen) {
    let tasks = null;
    try {
      const all = await delegate.loadRecordsStrict?.();
      if (Array.isArray(all)) tasks = new Set(all.map(rootOf));
    } catch (e) {
      log.warn?.(`[task-questions] couldn't read the tasks to retire gone ones: ${errorText(e)}`);
    }
    // a task whose record is gone: where its question can go on (a chat), or that nowhere is left
    const homes = new Map(); // question id → { chat } | { gone: true }
    if (tasks && sessions?.exists) {
      // (a reply still owed goes to the task's own form: it is moved once that is done)
      for (const q of (await readLoose()).filter((x) => x.state === "open" && x.rootJobId && !tasks.has(x.rootJobId) && !x.pendingReply && seen.has(x.id))) {
        try {
          const standIn = await sessions.standIn?.(q.parentSessionID);
          if (standIn === null) continue;
          const chat = standIn ?? (await liveEnds([q.parentSessionID])).get(q.parentSessionID) ?? q.parentSessionID;
          homes.set(q.id, (await sessions.exists(chat)) === false ? { gone: true } : { chat });
        } catch (e) {
          log.warn?.(`[task-questions] couldn't find a chat for ${q.id} (the next pass tries again): ${errorText(e)}`);
        }
      }
    }
    // a conversation (chat, agent chat, subagent) that is definitely gone can't be answered: only a definite "no" counts
    const gone = new Set();
    if (sessions?.exists) {
      for (const q of (await readLoose()).filter((x) => x.state === "open" && !x.rootJobId && seen.has(x.id))) {
        try {
          if ((await sessions.exists(q.parentSessionID)) === false) gone.add(q.id);
        } catch {
          /* unknown proves nothing */
        }
      }
    }
    try {
      const lapsed = await mutate((list) => {
        const t = now();
        const hit = [];
        for (const q of list) {
          if (q.state !== "open" || q.delivering || !seen.has(q.id)) continue;
          // a job's question moves to a chat once its task is gone, and lapses with that chat; a chat's or a subagent's with its conversation; any with age
          const home = q.rootJobId ? homes.get(q.id) : null;
          const why = home?.gone ? TASK_GONE : !q.rootJobId && gone.has(q.id) ? CHAT_GONE : t - Math.max(q.askedAt ?? t, q.restoredAt ?? 0) > KEEP_MS ? TOO_OLD : null;
          if (!why && !home) continue;
          if (!why) {
            Object.assign(q, { fromTask: q.taskName || "a task", rootJobId: "", jobId: "", owner: { kind: "chat" }, sessionID: home.chat, childSessionID: home.chat, parentSessionID: home.chat, error: null });
            hit.push(wire(q));
            continue;
          }
          q.state = "lapsed";
          q.lapsedAt = t;
          q.error = why;
          hit.push(wire(q));
        }
        return { write: hit.length > 0, result: hit };
      });
      for (const q of lapsed) hint(q); // (lapsed, or moved to a chat)
    } catch (e) {
      log.warn?.(`[task-questions] sweep: ${errorText(e)}`);
    }
  }

  return {
    capture,
    captureSession,
    keepAborted,
    raise,
    withdraw,
    onBoxAnswer: (kind, handle) => boxHandlers.set(kind, handle),
    pendingReplyFormIds,
    listFacts,
    get,
    read,
    hasForm,
    answer,
    answerRecommended,
    idle,
    settle,
    noteKind,
    dismiss,
    listOpen,
    openFor,
    openCountFor,
    hasOpen,
    openCardRefs,
    hasWithdrawn,
    takeDown,
    putBack,
    clearObsolete,
    userStop,
    waitingFor,
    onRoundSettled,
    sweep,
    // the ending gate's side of the store (delegate.mjs)
    pendingSteer,
    markContinuePending,
    hasContinuePending,
    owedSessions,
  };
}
