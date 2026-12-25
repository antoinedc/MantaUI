// What feeds the pings (work modes S3, round 9 §3) from the box's own stores: the decisions that wait in Needs you, and the runs that failed with nobody on them.
// The rules (windows, wording, suppression) are `pings.mjs`; this file only finds the facts, each from one indexed, bounded read or from the Needs-you read the sidebar
// already pays for (never a new scan of the job store, the routines or the opencode database).
import { voiceCovers } from "../tracker/settle.mjs";
import { needsCountsOf } from "./needsCounts.mjs";
import { FAILURE_WAIT_MS } from "./pings.mjs";

/** A failure that ended longer ago than this when the box was down is not announced late (a restart after a long stop would otherwise ping the whole backlog). */
export const FAILURE_LOOKBACK_MS = 60 * 60_000;
export const FAILURE_BATCH = 100;
const META_KEY = "ping:failures-scanned-to";

/**
 * The "Failed" rule of round 6 (work/statusReads.mjs `failed`) for a run: failed, the item still open, no newer run on the item, no hold on it, nothing waiting or claimed for it.
 * A routine's run is not looked at: the routine's own "failed" notification (its notify setting) is its one ping, so a failed routine run never pings twice.
 * Ranged: the runs that ended in one window, read from `item_run_strip`. Keyed: one run by its id (primary key), to ask again whether it is still unpicked.
 */
const failedUnpickedSql = (where, from, tail) => `SELECT r.job_id AS job_id, r.project_slug AS project_slug, r.item_id AS item_id, r.title AS run_title, r.ended_at AS ended_at, i.number AS number, i.title AS item_title
    FROM item_run r ${from} LEFT JOIN item i ON i.id=r.item_id
    WHERE r.status='failed' AND r.kind<>'routine' AND r.ended_at IS NOT NULL AND ${where}
      AND (r.item_id IS NULL OR i.state_category IN ('open','active'))
      AND NOT EXISTS (SELECT 1 FROM item_run n WHERE n.item_id=r.item_id AND n.created_at>r.ended_at)
      AND NOT EXISTS (SELECT 1 FROM item h WHERE h.id=r.item_id AND h.held IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM dispatch d WHERE d.item_id=r.item_id AND d.state IN ('waiting','claimed'))${tail}`;

export const SQL = Object.freeze({
  failedUnpicked: failedUnpickedSql("r.ended_at>? AND r.ended_at<=?", "INDEXED BY item_run_strip", `\n    ORDER BY r.ended_at LIMIT ${FAILURE_BATCH}`),
  failureOpen: failedUnpickedSql("r.job_id=?", "", ""),
  metaGet: "SELECT value FROM work_meta WHERE key=?",
  metaSet: "INSERT INTO work_meta(key,value,at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, at=excluded.at",
});

/**
 * The failure rule: ten minutes after a run failed, if nothing retried it, asked about it or picked it up, ONE ping. `scan()` (every minute) looks at the runs that ended between
 * where the last scan stopped and ten minutes ago; where it stopped is kept in `work_meta`, so a restart neither repeats nor skips. The first scan ever starts from "ten minutes ago":
 * a failure from before this rule existed is not announced.
 * @param {{ handle: { get, all, run }, failures: (f: { project: string, projectName: string, runs: object[] }) => Promise<unknown>|unknown, projectName?: (slug: string) => Promise<string|null>|string|null,
 *   now?: () => number, waitMs?: number, warn?: (...a: any[]) => void }} deps
 */
export function createFailureScan({ handle, failures, projectName = () => null, recoveryOn = false, now = Date.now, waitMs = FAILURE_WAIT_MS, warn = console.warn }) {
  return {
    async scan() {
      if (recoveryOn) return { scanned: 0, sent: 0 }; // "a check failed" is replaced by the failure's question
      const t = now();
      const to = t - waitMs;
      const stored = Number(handle.get(SQL.metaGet, META_KEY)?.value);
      const from = Math.max(Number.isFinite(stored) ? stored : to, to - FAILURE_LOOKBACK_MS);
      const rows = handle.all(SQL.failedUnpicked, from, to);
      // a project's failures of one scan are one ping
      const byProject = new Map();
      for (const r of rows) byProject.set(r.project_slug, [...(byProject.get(r.project_slug) ?? []), r]);
      let sent = 0;
      for (const [project, list] of byProject) {
        let name = null;
        try { name = await projectName(project); } catch (e) { warn("[pings] couldn't name a project:", e?.message ?? e); }
        const runs = list.map((r) => ({ runId: r.job_id, title: r.item_title || r.run_title, itemId: r.item_id ?? null, number: r.number ?? null, isOpen: () => handle.get(SQL.failureOpen, r.job_id) != null }));
        if (await failures({ project, projectName: name ?? project, runs })) sent += 1;
      }
      // a full batch means more waited behind it: the next scan carries on from the last one read
      handle.run(SQL.metaSet, META_KEY, String(rows.length === FAILURE_BATCH ? rows[rows.length - 1].ended_at : to), t);
      return { scanned: rows.length, sent };
    },
  };
}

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
    out.push({ id: `question:${q.id}`, project: q.project ?? null, text: first(q.questions?.[0]?.question, q.taskName, "A question is waiting for you."), sessionId: q.parentSessionID || q.sessionID || null, cardKey: `question:${q.id}`, at: num(q.askedAt), ...(questionExtras(q) ? { extras: questionExtras(q) } : {}) });
  }
  for (const r of needs.reviews ?? []) {
    if (r?.endedBlocked !== true) continue;
    out.push({ id: `review:${r.jobId}`, project: r.project ?? null, text: first(r.decision?.questions?.[0]?.question, r.name), sessionId: null, cardKey: null, at: num(r.finishedAt), extras: { timeSensitive: true } });
  }
  // (a chat's question carries no time of its own: the read stamps it with the moment it was read)
  for (const q of needs.chatQuestions ?? []) out.push({ id: String(q.id), project: null, text: first(q.question), sessionId: q.sessionId ?? null, cardKey: null, at: null, extras: { timeSensitive: true } });
  for (const w of needs.itemWaits ?? []) {
    if (w.quiet) continue; // a failure from before recovery was switched on: it asks, without a notification
    const card = w.waitId != null && Number.isInteger(w.holdSeq) ? `wait:${w.waitId}:${w.holdSeq}` : null; // (the key Home's card has)
    out.push({ id: card ?? `wait:${w.reason}:${w.project ?? ""}:${w.since}`, project: w.project ?? null, text: first(w.question, w.text, w.title), sessionId: null, cardKey: card, at: num(w.since), ...(waitExtras(w) ? { extras: waitExtras(w) } : {}) });
  }
  for (const c of needs.changes ?? []) out.push({ id: `change:${c.id}`, project: needs.changeProjects?.[c.id] ?? null, text: first(c.title, c.summary, c.description, "A change is waiting for your OK."), sessionId: null, cardKey: null, at: num(c.createdAt) });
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

/** Where the watch keeps what it has seen across restarts: one `work_meta` row (the way the failure scan keeps where it stopped). */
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
 * Turns the Needs-you read into pings: an entry that is NEW is handed to `decision` (sent at once for a project's first, grouped with the follow-ups inside the window); one that goes away is withdrawn.
 *
 * What is new. The read is the box's merge of five sources, and a source that fails reads as empty, so a read is never trusted to say what ALREADY waited:
 *  - an entry with a time is new when it was asked after the point the watch counts from, which the process fixes once: a minute before the last read of the process before it (`seen.at`,
 *    kept in `store`: what was raised while the box was down is new), or, the very first time ever, when the box started (`bootAt`). An old entry that a failed source left out of an
 *    earlier read is old when it shows up, whatever that read held.
 *  - an entry with no time (a chat's question) is new when it is not among the ids already seen, once there is a record of what was seen (in memory or kept in `store`); the first ever read
 *    of all only records them. The ids seen are only ever added to (the most recent 500), so a partial read can't make them look new later.
 * A read that fails changes nothing: the point is set by the first read that works.
 * `poke()` is told when the read may have moved (a hint); it reads once the burst is over.
 * `badge(count)` is told the desktop's Needs-you number at every read (the phone's icon number follows it).
 * @param {{ badge?: (count: number) => unknown, read: () => Promise<object>, decision: (d: object) => unknown, withdraw: (id: string) => unknown, placeSession?: (sessionId: string) => Promise<string|null>,
 *   projectName?: (slug: string) => Promise<string|null>|string|null, store?: { load: () => { ids: string[], at: number }|null, save: (s: { ids: string[], at: number }) => void },
 *   now?: () => number, bootAt?: number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, debounceMs?: number, warn?: (...a: any[]) => void }} deps
 */
export function createDecisionWatch({ read, decision, withdraw, badge = () => {}, placeSession = async () => null, projectName = () => null, store = null, now = Date.now, bootAt = now(), setTimer = setTimeout, clearTimer = clearTimeout, debounceMs = 1500, warn = console.warn }) {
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
    // what was seen is recorded BEFORE the (slow) naming below, so a poke that overlaps can't announce the same entry twice
    const kept = [...new Set([...(seen?.ids ?? []), ...ids])].slice(-SEEN_KEEP);
    seen = { ids: new Set(kept), at: t };
    known = ids;
    try { store?.save({ ids: kept, at: t }); } catch (e) { warn("[pings] couldn't keep what was seen:", e?.message ?? e); }
    for (const e of fresh) {
      const slug = await projectOf(e);
      let name = null;
      try { name = slug ? await projectName(slug) : null; } catch (err) { warn("[pings] couldn't name a project:", err?.message ?? err); }
      decision({ id: e.id, project: slug, projectName: name, text: e.text, sessionId: e.sessionId, cardKey: e.cardKey, ...(e.extras ? { extras: e.extras } : {}) });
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
