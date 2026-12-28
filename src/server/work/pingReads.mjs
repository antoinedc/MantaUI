// What the Needs-you read says (notify by judgment): the entries that wait for the person, which of them are new, and the phone's icon number. Nothing here sends a
// notification: a new entry is handed to the news (tracker/news.mjs), which decides who judges it. The facts come from the Needs-you read the sidebar already pays for (never a
// new scan of the job store, the routines or the opencode database).
import { voiceCovers } from "../tracker/settle.mjs";
import { needsCountsOf } from "./needsCounts.mjs";

export const SQL = Object.freeze({
  metaGet: "SELECT value FROM work_meta WHERE key=?",
  metaSet: "INSERT INTO work_meta(key,value,at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, at=excluded.at",
});

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const num = (n) => (Number.isFinite(n) && n > 0 ? n : null);
const first = (...texts) => texts.map(oneLine).find(Boolean) ?? "";
/** An alert's buttons need no tap only when every answer it offers is covered. */
const alertConfirm = (act, answers) => !(answers.length && answers.every((a) => voiceCovers(act, a)));
/** A lone single-choice question of a stored question (`agents:question-answer`): what the phone can answer it with. */
function questionExtras(q) {
  const only = q.questions?.length === 1 ? q.questions[0] : null;
  if (!only || only.multiple === true) return null;
  const answers = (only.options ?? []).map((o) => o?.label).filter(Boolean);
  return { ...(answers.length ? { answers } : {}), answerRef: { type: "question", id: q.id }, confirm: alertConfirm(q.act, answers) };
}
/** A tracker hold (`agents:item-wait-answer`). One whose choices are sent as other values than their words (a project, an agent) is answered in the app. */
function waitExtras(w) {
  const stopped = w.next?.how === "round" ? { timeSensitive: true } : {}; // the task that asked was stopped on it
  if (!w.waitId || !Number.isInteger(w.holdSeq) || w.optionValues) return Object.keys(stopped).length ? stopped : null;
  return { ...(w.options?.length ? { answers: w.options } : {}), answerRef: { type: "wait", id: w.waitId, holdSeq: w.holdSeq }, confirm: alertConfirm(w.act, w.options ?? []), ...stopped };
}

/**
 * The decisions that wait for the person, one per entry of the Needs-you read that Home draws as a card or a row: a question a task or a chat asked, a task that ended on a
 * decision, an agent asking in its own conversation, a hold of the tracker, a change the Architect proposes. `id` is stable while the ask is open; `cardKey` is the Home card's key
 * (only a question and a hold are cards); `project` is null when the read doesn't say (a chat's question: the caller places its session).
 * `at` is when it was asked, or null when the read doesn't say. `sessionId` is the chat it was asked in (a banner click lands there).
 * `extras`, when there is any, rides on a lone ping: the answers, what they are sent back with, and `timeSensitive` when the asking run is stopped on it.
 * @returns {Array<{ id: string, project: string|null, text: string, sessionId: string|null, cardKey: string|null, at: number|null, extras?: object }>}
 */
export function decisionEntries(needs) {
  if (!needs) return [];
  const out = [];
  for (const q of needs.questions ?? []) {
    if (q?.state !== "open") continue;
    out.push({ id: `question:${q.id}`, project: q.project ?? null, text: first(q.questions?.[0]?.question, q.taskName, "A question is waiting for you."), sessionId: q.parentSessionID || q.sessionID || null, cardKey: `question:${q.id}`, at: num(q.askedAt), ...(q.rootJobId || q.jobId ? { jobId: q.jobId || q.rootJobId } : {}), ...(questionExtras(q) ? { extras: questionExtras(q) } : {}) });
  }
  for (const r of needs.reviews ?? []) {
    if (r?.endedBlocked !== true) continue;
    out.push({ id: `review:${r.jobId}`, project: r.project ?? null, text: first(r.decision?.questions?.[0]?.question, r.name), sessionId: null, cardKey: null, at: num(r.finishedAt), jobId: r.jobId, extras: { timeSensitive: true } });
  }
  // (a chat's question carries no time of its own: the read stamps it with the moment it was read)
  for (const q of needs.chatQuestions ?? []) out.push({ id: String(q.id), project: null, text: first(q.question), sessionId: q.sessionId ?? null, cardKey: null, at: null, extras: { timeSensitive: true } });
  for (const w of needs.itemWaits ?? []) {
    if (w.quiet) continue; // a failure from before recovery was switched on: it asks, without a notification
    const card = w.waitId != null && Number.isInteger(w.holdSeq) ? `wait:${w.waitId}:${w.holdSeq}` : null; // (the key Home's card has)
    out.push({ id: card ?? `wait:${w.reason}:${w.project ?? ""}:${w.since}`, project: w.project ?? null, text: first(w.question, w.text, w.title), sessionId: null, cardKey: card, at: num(w.since), box: true, ...(waitExtras(w) ? { extras: waitExtras(w) } : {}) });
  }
  for (const c of needs.changes ?? []) out.push({ id: `change:${c.id}`, project: needs.changeProjects?.[c.id] ?? null, text: first(c.title, c.summary, c.description, "A change is waiting for your OK."), sessionId: null, cardKey: null, at: num(c.createdAt), ...(c.origin?.kind === "job" ? { jobId: c.origin.jobId } : {}) });
  return out;
}

const BADGE_KEY = "ping:badge-sent";
/** The icon number the phones were last sent, kept across restarts (a `work_meta` row). */
export function badgeStore(handle, now = Date.now) {
  return {
    load() {
      const n = Number.parseInt(handle.get(SQL.metaGet, BADGE_KEY)?.value ?? "", 10);
      return Number.isInteger(n) && n >= 0 ? n : null;
    },
    /** Did a number sent alone lower the icon last? */
    lowered() { return String(handle.get(SQL.metaGet, BADGE_KEY)?.value ?? "").endsWith(" lowered"); },
    save(n, lowered = false) { handle.run(SQL.metaSet, BADGE_KEY, lowered ? `${n} lowered` : String(n), now()); },
  };
}

const SEEN_KEY = "ping:decisions-seen";
const SEEN_KEEP = 500;
/** A read can trail what it reads (the Needs-you memo keeps an answer a few seconds): the point a restart counts from is this long before the last read of the process before it. */
export const READ_LAG_MS = 60_000;

/** Where the watch keeps what it has seen across restarts: one `work_meta` row. */
export function seenStore(handle, now = Date.now) {
  return {
    load() {
      try {
        const v = JSON.parse(handle.get(SQL.metaGet, SEEN_KEY)?.value ?? "null");
        return v && Array.isArray(v.ids) && Number.isFinite(v.at) ? { ids: v.ids.map(String), at: v.at } : null;
      } catch { return null; }
    },
    save({ ids, at }) { handle.run(SQL.metaSet, SEEN_KEY, JSON.stringify({ ids, at }), now()); },
  };
}

/**
 * Turns the Needs-you read into changes: an entry that is NEW is handed to `decision`, with its project; one that goes away is withdrawn.
 *
 * What is new. The read is the box's merge of five sources, and a source that fails reads as empty, so a read is never trusted to say what ALREADY waited:
 *  - an entry with a time is new when it was asked after the point the watch counts from, which the process fixes once: a minute before the last read of the process before it (`seen.at`,
 *    kept in `store`: what was raised while the box was down is new), or, the very first time ever, when the box started (`bootAt`). An old entry that a failed source left out of an
 *    earlier read is old when it shows up, whatever that read held.
 *  - an entry with no time (a chat's question) is new when it is not among the ids already seen, once there is a record of what was seen (in memory or kept in `store`); the first ever read
 *    of all only records them. The ids seen are only ever added to (the most recent 500), so a partial read can't make them look new later.
 * A read that fails changes nothing: the point is set by the first read that works.
 * `poke()` is told when the read may have moved (a hint); it reads once the burst is over.
 * `stillOpen(ids)` is told the ids that wait at every read.
 * `badge(count)` is told the desktop's Needs-you number at every read (the phone's icon number follows it).
 * @param {{ badge?: (count: number) => unknown, read: () => Promise<object>, decision: (entry: object) => unknown, withdraw: (id: string) => unknown, placeSession?: (sessionId: string) => Promise<string|null>,
 *   store?: { load: () => { ids: string[], at: number }|null, save: (s: { ids: string[], at: number }) => void },
 *   now?: () => number, bootAt?: number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, debounceMs?: number, warn?: (...a: any[]) => void }} deps
 */
export function createDecisionWatch({ read, decision, withdraw, stillOpen = () => {}, badge = () => {}, placeSession = async () => null, store = null, now = Date.now, bootAt = now(), setTimer = setTimeout, clearTimer = clearTimeout, debounceMs = 1500, warn = console.warn }) {
  let known = null; // ids waiting at the last read; null before the first that worked
  let seen = undefined; // { ids: Set, at } once loaded (null: nothing seen yet, ever)
  let since; // the point an entry's time is compared with, set by the first read that works
  let timer = null;
  let running = null;
  let again = false; // poked while a read was out: read once more when it ends
  const placed = new Map(); // session → project (a session doesn't move)

  async function projectOf(entry) {
    if (entry.project || !entry.sessionId) return entry.project;
    if (placed.has(entry.sessionId)) return placed.get(entry.sessionId);
    try {
      const slug = await placeSession(entry.sessionId);
      placed.set(entry.sessionId, slug ?? null);
      return slug ?? null;
    } catch (e) {
      warn("[pings] couldn't place a chat's question:", e?.message ?? e);
      return null;
    }
  }

  function loadSeen() {
    if (seen !== undefined) return;
    let kept = null;
    try { kept = store?.load() ?? null; } catch (e) { warn("[pings] couldn't read what was seen:", e?.message ?? e); }
    seen = kept ? { ids: new Set(kept.ids), at: kept.at } : null;
  }

  async function run() {
    const needs = await read();
    const entries = decisionEntries(needs);
    badge(needsCountsOf(needs).total);
    loadSeen();
    const t = now();
    const ids = new Set(entries.map((e) => e.id));
    since ??= seen ? seen.at - READ_LAG_MS : bootAt; // (fixed for the life of the process: a read, partial or not, never moves it)
    const isNew = (e) => !(known?.has(e.id) || seen?.ids.has(e.id)) && (e.at != null ? e.at >= since : seen != null);
    const fresh = entries.filter(isNew);
    if (known) for (const id of known) if (!ids.has(id)) withdraw(id);
    stillOpen([...ids]); // (one that came back isn't new, but what was set aside when it went is wanted again)
    // what was seen is recorded BEFORE the (slow) placing below, so a poke that overlaps can't announce the same entry twice
    const kept = [...new Set([...(seen?.ids ?? []), ...ids])].slice(-SEEN_KEEP);
    seen = { ids: new Set(kept), at: t };
    known = ids;
    try { store?.save({ ids: kept, at: t }); } catch (e) { warn("[pings] couldn't keep what was seen:", e?.message ?? e); }
    for (const e of fresh) {
      decision({ ...e, project: await projectOf(e) });
    }
  }

  function once() {
    if (running) return running;
    running = run().catch((e) => warn("[pings] couldn't read what waits for the person:", e?.message ?? e)).finally(() => {
      running = null;
      if (again) { again = false; api.poke(); }
    });
    return running;
  }

  const api = {
    /** Read now (the start-up read, the slow backstop). */
    check: once,
    /** The read may have moved: read after a short quiet. */
    poke() {
      if (running) { again = true; return; }
      if (timer) return;
      timer = setTimer(() => { timer = null; void once(); }, debounceMs);
      timer?.unref?.();
    },
    stop() { if (timer) clearTimer(timer); timer = null; },
  };
  return api;
}
