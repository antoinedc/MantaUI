// What feeds the pings (work modes S3, round 9 §3) from the box's own stores: the decisions that wait in Needs you, and the runs that failed with nobody on them.
// The rules (windows, wording, suppression) are `pings.mjs`; this file only finds the facts, each from one indexed, bounded read or from the Needs-you read the sidebar
// already pays for (never a new scan of the job store, the routines or the opencode database).
import { FAILURE_WAIT_MS } from "./pings.mjs";

/** A failure that ended longer ago than this when the box was down is not announced late (a restart after a long stop would otherwise ping the whole backlog). */
export const FAILURE_LOOKBACK_MS = 60 * 60_000;
export const FAILURE_BATCH = 100;
const META_KEY = "ping:failures-scanned-to";

export const SQL = Object.freeze({
  // The "Failed" rule of round 6 (work/statusReads.mjs `failed`), for the runs that ended in one window: failed, the item still open, no newer run on it, no hold on it, nothing
  // waiting or claimed for it. The ended range is read from `item_run_strip`; the item and its newer-run / hold / dispatch checks are keyed lookups.
  failedUnpicked: `SELECT r.job_id AS job_id, r.project_slug AS project_slug, r.item_id AS item_id, r.title AS run_title, r.ended_at AS ended_at, i.number AS number, i.title AS item_title
    FROM item_run r INDEXED BY item_run_strip LEFT JOIN item i ON i.id=r.item_id
    WHERE r.status='failed' AND r.ended_at IS NOT NULL AND r.ended_at>? AND r.ended_at<=?
      AND (r.item_id IS NULL OR i.state_category IN ('open','active'))
      AND NOT EXISTS (SELECT 1 FROM item_run n WHERE n.item_id=r.item_id AND n.created_at>r.ended_at)
      AND NOT EXISTS (SELECT 1 FROM item h WHERE h.id=r.item_id AND h.held IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM dispatch d WHERE d.item_id=r.item_id AND d.state IN ('waiting','claimed'))
    ORDER BY r.ended_at LIMIT ${FAILURE_BATCH}`,
  metaGet: "SELECT value FROM work_meta WHERE key=?",
  metaSet: "INSERT INTO work_meta(key,value,at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, at=excluded.at",
});

/**
 * The failure rule: ten minutes after a run failed, if nothing retried it, asked about it or picked it up, ONE ping. `scan()` (every minute) looks at the runs that ended between
 * where the last scan stopped and ten minutes ago; where it stopped is kept in `work_meta`, so a restart neither repeats nor skips. The first scan ever starts from "ten minutes ago":
 * a failure from before this rule existed is not announced.
 * @param {{ handle: { get, all, run }, failure: (f: object) => Promise<unknown>|unknown, projectName?: (slug: string) => Promise<string|null>|string|null,
 *   now?: () => number, waitMs?: number, warn?: (...a: any[]) => void }} deps
 */
export function createFailureScan({ handle, failure, projectName = () => null, now = Date.now, waitMs = FAILURE_WAIT_MS, warn = console.warn }) {
  return {
    async scan() {
      const t = now();
      const to = t - waitMs;
      const stored = Number(handle.get(SQL.metaGet, META_KEY)?.value);
      const from = Math.max(Number.isFinite(stored) ? stored : to, to - FAILURE_LOOKBACK_MS);
      const rows = handle.all(SQL.failedUnpicked, from, to);
      let sent = 0;
      for (const r of rows) {
        let name = null;
        try { name = await projectName(r.project_slug); } catch (e) { warn("[pings] couldn't name a project:", e?.message ?? e); }
        if (await failure({ runId: r.job_id, project: r.project_slug, projectName: name ?? r.project_slug, title: r.item_title || r.run_title, itemId: r.item_id ?? null, number: r.number ?? null })) sent += 1;
      }
      // a full batch means more waited behind it: the next scan carries on from the last one read
      handle.run(SQL.metaSet, META_KEY, String(rows.length === FAILURE_BATCH ? rows[rows.length - 1].ended_at : to), t);
      return { scanned: rows.length, sent };
    },
  };
}

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const first = (...texts) => texts.map(oneLine).find(Boolean) ?? "";

/**
 * The decisions that wait for the person, one per entry of the Needs-you read that Home draws as a card or a row: a question a task or a chat asked, a task that ended on a
 * decision, an agent asking in its own conversation, a hold of the tracker, a change the Architect proposes. `id` is stable while the ask is open; `cardKey` is the Home card's key
 * (only a question and a hold are cards); `project` is null when the read doesn't say (a chat's question: the caller places its session).
 * @returns {Array<{ id: string, project: string|null, text: string, sessionId: string|null, cardKey: string|null }>}
 */
export function decisionEntries(needs) {
  if (!needs) return [];
  const out = [];
  for (const q of needs.questions ?? []) {
    if (q?.state !== "open") continue;
    out.push({ id: `question:${q.id}`, project: q.project ?? null, text: first(q.questions?.[0]?.question, q.taskName, "A question is waiting for you."), sessionId: null, cardKey: `question:${q.id}` });
  }
  for (const r of needs.reviews ?? []) {
    if (r?.endedBlocked !== true) continue;
    out.push({ id: `review:${r.jobId}`, project: r.project ?? null, text: first(r.decision?.questions?.[0]?.question, r.name), sessionId: null, cardKey: null });
  }
  for (const q of needs.chatQuestions ?? []) out.push({ id: String(q.id), project: null, text: first(q.question), sessionId: q.sessionId ?? null, cardKey: null });
  for (const w of needs.itemWaits ?? []) {
    const card = w.waitId != null && Number.isInteger(w.holdSeq) ? `wait:${w.waitId}:${w.holdSeq}` : null; // (the key Home's card has)
    out.push({ id: card ?? `wait:${w.reason}:${w.project ?? ""}:${w.since}`, project: w.project ?? null, text: first(w.question, w.text, w.title), sessionId: null, cardKey: card });
  }
  for (const c of needs.changes ?? []) out.push({ id: `change:${c.id}`, project: needs.changeProjects?.[c.id] ?? null, text: first(c.title, c.summary, c.description, "A change is waiting for your OK."), sessionId: null, cardKey: null });
  return out;
}

/**
 * Turns the Needs-you read into pings: an entry that appears is handed to `decision` (held for the grouping window, then one ping per project); one that goes away is withdrawn.
 * The first read only records what is already waiting (nothing waiting at start-up pings). `poke()` is told when the read may have moved (a hint); it reads once the burst is over.
 * @param {{ read: () => Promise<object>, decision: (d: object) => unknown, withdraw: (id: string) => unknown, placeSession?: (sessionId: string) => Promise<string|null>,
 *   projectName?: (slug: string) => Promise<string|null>|string|null, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, debounceMs?: number, warn?: (...a: any[]) => void }} deps
 */
export function createDecisionWatch({ read, decision, withdraw, placeSession = async () => null, projectName = () => null, setTimer = setTimeout, clearTimer = clearTimeout, debounceMs = 1500, warn = console.warn }) {
  let known = null; // ids waiting at the last read; null before the first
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

  async function run() {
    const entries = decisionEntries(await read());
    const ids = new Set(entries.map((e) => e.id));
    if (known) {
      for (const id of known) if (!ids.has(id)) withdraw(id);
      for (const e of entries) {
        if (known.has(e.id)) continue;
        const slug = await projectOf(e);
        let name = null;
        try { name = slug ? await projectName(slug) : null; } catch (err) { warn("[pings] couldn't name a project:", err?.message ?? err); }
        decision({ id: e.id, project: slug, projectName: name, text: e.text, sessionId: e.sessionId, cardKey: e.cardKey });
      }
    }
    known = ids;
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
    /** Read now (the start-up read that records what already waits, the slow backstop). */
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
