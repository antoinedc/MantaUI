// The one line a Fleet row shows about what a session is doing now (docs/superpowers/specs/2026-11-28-fleet-redesign.md §5b).
//
// It is the background job card's own line, for ANY session: the latest `progress_report` label while it is fresh, else the
// in-progress to-do item, else the last short line the assistant wrote. The first two are exactly `headlineOf` of the job
// card (jobProgressView.mjs), so a chat and a job say the same kind of thing the same way. Never a subagent's name.
// Pure priority logic, plus a reader whose I/O is injected.

import { LABEL_FRESH_MS, headlineOf, normalizeChecklist } from "./jobProgressView.mjs";

/** A line is at most this many characters. */
export const LINE_MAX = 120;

const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1).replace(/\s+$/, "")}…` : s);

/** The last short line of an assistant message: last non-empty line, fences and markdown marks removed, one line, capped. "" when none. */
export function statusLineOf(text, max = LINE_MAX) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i];
    if (/^\s*(```|~~~)/.test(raw)) continue;
    // eslint-disable-next-line no-control-regex
    const clean = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/^[\s#>*+-]+/, "").replace(/[`*_]+/g, "").replace(/\s+/g, " ").trim();
    if (clean) return clip(clean, max);
  }
  return "";
}

/**
 * The line for one session. Every input is optional.
 * @param {object} a
 * @param {{label?: string, updatedAt?: number}|null} [a.report] the session's own `progress_report` record
 * @param {Array<{content?: string, text?: string, status?: string}>|null} [a.todos] the session's live to-do list
 * @param {{label?: string, labelAt?: number|null, checklist?: Array<{text: string, status: string}>|null}|null} [a.jobProgress] a job row's record
 * @param {string} [a.lastAssistant] the session's last assistant message
 * @param {number} a.now
 */
export function sessionOneLiner({ report = null, todos = null, jobProgress = null, lastAssistant = "", now } = {}) {
  // the newer of the job record's label and the session's own report
  let label = "";
  let labelAt = null;
  const consider = (text, at) => {
    if (typeof text !== "string" || !text.trim() || !Number.isFinite(at)) return;
    if (labelAt == null || at > labelAt) {
      label = text;
      labelAt = at;
    }
  };
  consider(jobProgress?.label, jobProgress?.labelAt);
  consider(report?.label, report?.updatedAt);
  const checklist = Array.isArray(jobProgress?.checklist) && jobProgress.checklist.length > 0 ? jobProgress.checklist : normalizeChecklist(todos);
  const { headline } = headlineOf({ label, labelAt, checklist: checklist ?? [] }, { now });
  return headline || statusLineOf(lastAssistant);
}

/** The remembered lines: more than one list's rows, so a long list is not read again on every ask. */
const LAST_KEPT = 2000;
/** How many of the rows the database can't answer are asked from opencode at once. */
const FALLBACK_AT_ONCE = 4;

/**
 * A reader of lines. `readReports()` → `{ [sessionId]: record }` (one read of the progress store per `read`), `todosOf(sid)` the
 * interpreter's live to-do list. A row the report and the to-do say nothing about shows the session's last assistant text
 * (remembered briefly): `readLastLines(ids)` → `{ [sessionId]: text }` answers all of them in one read, for the sessions it has.
 * The others (and all of them when that read fails) are asked one by one with `lastAssistantOf(sid, { signal })`, a few at a
 * time and within `fallbackMs` for the whole batch; a row out of time keeps its last known line. A failing read is never an
 * error on a display read.
 */
export function createSessionLines({ readReports, todosOf = () => null, readLastLines = async () => ({}), lastAssistantOf = async () => "", now = Date.now, cacheMs = 20_000, fallbackMs = 3_000, log = console } = {}) {
  const lastCache = new Map(); // sid → { at, text }
  function remember(sid, text) {
    lastCache.delete(sid);
    lastCache.set(sid, { at: now(), text });
    for (const k of lastCache.keys()) {
      if (lastCache.size <= LAST_KEPT) break;
      lastCache.delete(k);
    }
  }

  async function askOneByOne(sids, out) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), fallbackMs);
    // raced too: a read that doesn't watch the signal must not hold the list
    const late = new Promise((_, reject) => abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true }));
    late.catch(() => {});
    const queue = [...sids];
    const worker = async () => {
      while (queue.length > 0 && !abort.signal.aborted) {
        const sid = queue.shift();
        try {
          const text = String((await Promise.race([lastAssistantOf(sid, { signal: abort.signal }), late])) ?? "");
          remember(sid, text);
          out.set(sid, text);
        } catch {
          if (!abort.signal.aborted) remember(sid, out.get(sid));
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: FALLBACK_AT_ONCE }, worker));
    } finally {
      clearTimeout(timer);
    }
  }

  /** sid → last assistant text, for every id given. */
  async function lastAssistants(sids) {
    const out = new Map();
    const stale = [];
    for (const sid of new Set(sids)) {
      const hit = lastCache.get(sid);
      out.set(sid, hit?.text ?? "");
      if (!hit || now() - hit.at >= cacheMs) stale.push(sid);
    }
    if (stale.length === 0) return out;
    let found = {};
    try {
      found = (await readLastLines(stale)) ?? {};
    } catch (e) {
      log.warn(`[session-lines] couldn't read the last lines from the database: ${e?.message ?? e}`);
    }
    const missing = [];
    for (const sid of stale) {
      if (!Object.hasOwn(found, sid)) {
        missing.push(sid);
        continue;
      }
      const text = String(found[sid] ?? "");
      remember(sid, text);
      out.set(sid, text);
    }
    if (missing.length > 0) await askOneByOne(missing, out);
    return out;
  }

  return {
    /** @param {Array<{sessionId: string, jobProgress?: object|null}>} targets @returns {Promise<Record<string, string>>} */
    async read(targets) {
      let reports = {};
      try {
        reports = (await readReports?.()) ?? {};
      } catch {
        reports = {};
      }
      const out = {};
      const silent = []; // rows the report and the to-do say nothing about
      for (const t of targets ?? []) {
        if (!t?.sessionId) continue;
        let todos = null;
        try {
          todos = todosOf(t.sessionId) ?? null;
        } catch {
          todos = null;
        }
        const input = { report: reports[t.sessionId] ?? null, todos, jobProgress: t.jobProgress ?? null, now: now() };
        out[t.sessionId] = sessionOneLiner(input);
        if (!out[t.sessionId]) silent.push({ sessionId: t.sessionId, input });
      }
      const last = await lastAssistants(silent.map((s) => s.sessionId));
      for (const { sessionId, input } of silent) out[sessionId] = sessionOneLiner({ ...input, lastAssistant: last.get(sessionId) });
      return out;
    },
  };
}

export { LABEL_FRESH_MS };
