// ===== The facts the Projects overview's summary writer is given about WHAT HAPPENED (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5) =====
//
// The model judges what is relevant; the box computes the facts. Everything here is deterministic and pure (the one exception, the excerpt
// reader, takes its I/O as injected functions): one timeline per project (newest first, 14 days, at most 25 events), the project's rhythm and
// "current stretch" so age is relative to how often the project is worked on, and the short, screened excerpts of the owner's own messages.
//
// An event is `{kind, at, by, title, …}`; the writer's `projectActivity` reader produces the raw ones, `annotateEvents` adds the two
// rhythm-relative facts (this stretch / earlier, how many events came after it) and `selectTimeline` applies the window and the caps.

import { looksPasted } from "./agentLearning.mjs";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const TIMELINE_WINDOW_MS = 14 * DAY_MS;
/** An event older than this is kept only while fewer than OLD_KEEP_BELOW newer events exist (a quiet project keeps last week's context, a busy one doesn't). */
export const OLD_EVENT_MS = 7 * DAY_MS;
export const OLD_KEEP_BELOW = 5;
export const EVENTS_MAX = 25;
export const EXCERPTS_MAX = 6;
export const EXCERPT_MAX_CHARS = 140;
/** Messages of the owner into one session closer together than this are one steer event (the newest one speaks). */
export const STEER_MERGE_MS = 10 * 60_000;
export const GAP_MIN_MS = 2 * HOUR_MS;
export const GAP_MAX_MS = 12 * HOUR_MS;

export const EVENT_KINDS = Object.freeze(["task-started", "task-ended", "session-started", "steer", "routine-run", "scheduled-run"]);
/** The kinds that carry a message of the owner (and so may carry an excerpt of it). */
export const OWNER_MESSAGE_KINDS = Object.freeze(["session-started", "steer"]);

// ---- rhythm ----

/** The median of a list of numbers (the mean of the middle two for an even count); NaN for an empty list. */
export function median(nums) {
  const a = [...nums].sort((x, y) => x - y);
  if (a.length === 0) return NaN;
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/**
 * The gap that ends a stretch of work: three times the median gap between consecutive events, kept between 2 and 12 hours. A project with
 * fewer than two events has no gaps: the shortest limit.
 * @param {number[]} sorted timestamps, ascending
 */
export function gapLimit(sorted) {
  const gaps = [];
  for (let i = 1; i < sorted.length; i++) gaps.push(sorted[i] - sorted[i - 1]);
  const m = median(gaps);
  if (!Number.isFinite(m)) return GAP_MIN_MS;
  return Math.min(GAP_MAX_MS, Math.max(GAP_MIN_MS, 3 * m));
}

const round1 = (n) => Math.round(n * 10) / 10;

/**
 * The project's rhythm from every event timestamp of the window (prompts of every origin, task starts and ends, routine runs):
 * active days of the last 14 (24-hour buckets back from now), active hours per active day (a clock hour with at least one event),
 * and the current stretch — the run of events back from the newest with no gap longer than `gapLimit`.
 * `stretchOf(at)` and `after(at)` answer per event: in the current stretch or earlier, and how many events came later.
 * @param {number[]} stamps
 * @param {number} now
 */
export function computeRhythm(stamps, now) {
  const sorted = [...new Set(stamps.filter((t) => Number.isFinite(t) && t > 0 && t <= now))].sort((a, b) => a - b);
  const days = new Set();
  const hoursByDay = new Map();
  for (const t of sorted) {
    const d = Math.floor((now - t) / DAY_MS);
    if (d < 0 || d >= 14) continue;
    days.add(d);
    if (!hoursByDay.has(d)) hoursByDay.set(d, new Set());
    hoursByDay.get(d).add(Math.floor(t / HOUR_MS));
  }
  const activeHours = [...hoursByDay.values()].reduce((n, s) => n + s.size, 0);
  const limit = gapLimit(sorted);
  let stretchStartedAt = sorted.length > 0 ? sorted[sorted.length - 1] : null;
  let previousStretchEndedAt = null;
  for (let i = sorted.length - 2; i >= 0; i--) {
    if (sorted[i + 1] - sorted[i] > limit) {
      previousStretchEndedAt = sorted[i];
      break;
    }
    stretchStartedAt = sorted[i];
  }
  const rhythm = { activeDays: days.size, activeHoursPerDay: days.size > 0 ? round1(activeHours / days.size) : 0, stretchStartedAt, previousStretchEndedAt };
  return {
    rhythm,
    gapMs: limit,
    stretchOf: (at) => (stretchStartedAt != null && at >= stretchStartedAt ? "this" : "earlier"),
    /** How many events (timestamps) came after `at`. */
    after: (at) => {
      let lo = 0;
      let hi = sorted.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid] <= at) lo = mid + 1;
        else hi = mid;
      }
      return sorted.length - lo;
    },
  };
}

// ---- the timeline ----

/**
 * Messages of the owner into one session that follow each other within 10 minutes are ONE steer event, the newest one (its time, its
 * excerpt source). Other events are untouched. The result is in no particular order.
 */
export function collapseSteers(events) {
  const bySession = new Map();
  const out = [];
  for (const e of events) {
    if (e.kind !== "steer" || !e.sessionId) out.push(e);
    else {
      if (!bySession.has(e.sessionId)) bySession.set(e.sessionId, []);
      bySession.get(e.sessionId).push(e);
    }
  }
  for (const list of bySession.values()) {
    list.sort((a, b) => a.at - b.at);
    let cur = null;
    for (const e of list) {
      if (cur && e.at - cur.at <= STEER_MERGE_MS) cur = e;
      else {
        if (cur) out.push(cur);
        cur = e;
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

/**
 * The timeline of one project: the window (14 days), owner steers collapsed, newest first, the older-than-7-days rule, at most 25, numbered
 * `n` = 1… newest first. Each event gets its rhythm-relative facts: `stretch` ("this" | "earlier") and `after` (how many events came after
 * it in the project — counted over every timestamp given, not only the ones that make the timeline).
 * @param {object[]} events raw events `{kind, at, by, title, …}`
 * @param {{stamps?: number[], now: number}} ctx `stamps`: the times of all other activity (prompts of any origin) — they count for the rhythm only
 * @returns {{timeline: object[], rhythm: object, annotated: object[]}} `annotated` = every windowed event with its facts (before the caps)
 */
export function buildTimeline(events, { stamps = [], now }) {
  const windowed = collapseSteers((events ?? []).filter((e) => e && Number.isFinite(e.at) && e.at > 0 && e.at <= now && now - e.at <= TIMELINE_WINDOW_MS));
  const { rhythm, stretchOf, after } = computeRhythm([...windowed.map((e) => e.at), ...(events ?? []).map((e) => e?.at), ...stamps], now);
  const annotated = windowed
    .map((e) => ({ ...e, stretch: stretchOf(e.at), after: after(e.at) }))
    .sort((a, b) => b.at - a.at);
  const kept = [];
  for (const e of annotated) {
    if (now - e.at > OLD_EVENT_MS && kept.length >= OLD_KEEP_BELOW) continue;
    kept.push(e);
    if (kept.length === EVENTS_MAX) break;
  }
  return { timeline: kept.map((e, i) => ({ ...e, n: i + 1 })), rhythm, annotated };
}

/** The ids (`n`) of the events newer than `cutoff`: what happened since the owner last saw the summary. */
export const newSinceOf = (timeline, cutoff) => timeline.filter((e) => e.at > cutoff).map((e) => e.n);

/** The newest ≤ 6 timeline events that carry a message of the owner: the only ones whose text is ever read. */
export const excerptTargets = (timeline) => timeline.filter((e) => OWNER_MESSAGE_KINDS.includes(e.kind) && e.sessionId && e.messageId).slice(0, EXCERPTS_MAX);

// ---- the excerpt of the owner's own message (§5.5) ----

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
// an absolute path: `~/a`, `/a/b`, `./a/b`, `C:\a` — at least two parts, so a lone `/command` or "and/or" is left alone
const PATH_RE = /(^|[\s"'(\[])((?:~|\.{1,2})?\/[^\s/"')\]]+(?:\/[^\s"')\]]*)+|~\/[^\s"')\]]+|[A-Za-z]:\\[^\s"')\]]+)/g;

/** Paths, addresses and e-mail addresses inside the text are replaced with "…". */
export function maskIdentifiers(text) {
  return String(text ?? "")
    .replace(URL_RE, "…")
    .replace(EMAIL_RE, "…")
    .replace(PATH_RE, (_m, lead) => `${lead}…`);
}

/** Whitespace collapsed, then cut to `max` characters at a word end with "…". */
function clipWords(text, max) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > max / 2 ? cut.slice(0, at) : cut).replace(/[\s.,:;–—-]+$/, "")}…`;
}

/**
 * The excerpt of the owner's message that goes to the writer, or null (the event then shows without text): skipped when it looks pasted
 * (long, fenced or log-like) or when the secret scan flags anything / can't run; paths, addresses and e-mail addresses are replaced with "…";
 * whitespace collapsed; at most 140 characters. Only the message's first text part is ever given here.
 * @param {string} text
 * @param {{scan: (text: string) => Promise<{clean: boolean, unavailable?: boolean}>}} deps
 * @returns {Promise<string|null>}
 */
export async function cleanExcerpt(text, { scan }) {
  const raw = String(text ?? "").trim();
  if (!raw || looksPasted(raw)) return null;
  let verdict;
  try {
    verdict = await scan(raw);
  } catch {
    return null; // a scan that can't run is not a pass
  }
  if (!verdict || verdict.clean !== true || verdict.unavailable === true) return null;
  const out = clipWords(maskIdentifiers(raw), EXCERPT_MAX_CHARS);
  return out && out !== "…" ? out : null;
}

/** A message's FIRST text part (what the owner typed; later parts are attachments or expansions); "" when it isn't one. */
export function firstTextOf(message) {
  const first = (Array.isArray(message?.parts) ? message.parts : []).find((p) => p?.type === "text" && typeof p.text === "string");
  return first && !first.synthetic ? first.text : "";
}

/**
 * `userExcerpt(sessionId, messageId)`: reads the ONE message and returns its cleaned excerpt — only when the box recorded that message as
 * the owner's own (`isUserAuthored`); anything else, an unreadable message, a scan that can't run → null. Never throws.
 * @param {object} d
 * @param {(sessionId: string, messageId: string) => Promise<object|null>} d.getMessage
 * @param {(messageId: string, ctx: {sessionID: string}) => boolean|Promise<boolean>} d.isUserAuthored
 * @param {(text: string) => Promise<{clean: boolean, unavailable?: boolean}>} d.scan
 */
export function createUserExcerptReader({ getMessage, isUserAuthored, scan }) {
  return async (sessionId, messageId) => {
    try {
      if (!sessionId || !messageId) return null;
      if (!(await isUserAuthored(messageId, { sessionID: sessionId }))) return null;
      const message = await getMessage(sessionId, messageId);
      return await cleanExcerpt(firstTextOf(message), { scan });
    } catch {
      return null;
    }
  };
}
