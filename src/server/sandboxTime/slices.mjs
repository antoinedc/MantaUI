// The time rules of the sandbox time report (spec 2026-12-28-sandbox-time-report.md, §3): a task's records become slices in which each
// moment counts once, and slices become the steps the page lists. Pure; times are milliseconds.
import { labelOf } from "./labels.mjs";

const PAUSE_OVER = 120_000;
const SHELLS = new Set(["shell", "bash"]);
// which of the records running at one moment has it: model, a foreground one, a background one, then waiting
const ORDER = ["tests", "builds", "checks", "installs", "git", "commands", "files"];
const rankOf = ({ kind, background }) => (kind === "model" ? 0 : kind === "waiting" ? 100 : 1 + ORDER.indexOf(kind) + (background ? ORDER.length : 0));

/** A record → `{ kind, from, to, background }`, `to` undefined while open; null: it has no time to count. */
function intervalOf(record, ends) {
  if (record.type === "assistant") return { kind: "model", from: record.created, to: record.streamed ?? record.completed };
  if (record.type !== "tool") return null;
  const kind = SHELLS.has(record.name) ? labelOf(record.command) : "files";
  if (record.shellID) return { kind, from: record.ran ?? record.created, to: ends.get(record.shellID), background: true };
  // a tool that hasn't run has not started yet
  if (record.completed === undefined) return { kind, from: record.ran, to: undefined };
  return { kind, from: record.ran ?? record.created, to: record.completed };
}

/**
 * `records`: `{ type: "assistant" | "tool" | "synthetic", … }` of one task, all its conversations. `live`: the task still runs, so an open
 * record counts up to `now`; else it is left out. `until`: read the task as it stood then. → `{ slices, now }`; a slice is
 * `{ from, to, kind, now? }`, one per stretch of one record, and `now` is `{ kind, since }` of what runs.
 */
export function slicesOf(records, { now, live, until }) {
  const ends = new Map(records.filter((r) => r.type === "synthetic").map((r) => [r.shellID, r.created]));
  let open = [];
  let closed = [];
  for (const record of records) {
    const i = intervalOf(record, ends);
    if (!i || !Number.isFinite(i.from) || (until !== undefined && i.from > until)) continue;
    if (Number.isFinite(i.to) && (until === undefined || i.to <= until)) closed.push(i);
    // (read as of `until`, a record that ended later was running then)
    else if (Number.isFinite(i.to)) closed.push({ ...i, to: until });
    else if (live) open.push(i);
  }
  // an open record ends now, or later when a machine's clock is ahead of the box's
  const end = Math.max(now, ...open.map((i) => i.from + 1), ...(open.length ? closed.map((i) => i.to) : []));
  open = open.map((i) => ({ ...i, to: end }));
  const slices = sweep([...closed, ...open]);
  const running = open.sort((a, b) => rankOf(a) - rankOf(b) || a.from - b.from)[0];
  if (!running) return { slices: slices.map(strip), now: null };
  return { slices: slices.map((s) => ({ ...strip(s), ...(s.source === running && s.to === end ? { now: true } : {}) })), now: { kind: running.kind, since: running.from } };
}

const strip = ({ from, to, kind }) => ({ from, to, kind });

/** Intervals → slices in order: the best-ranked one has each moment, and what nothing covers is `between` or a pause. */
function sweep(intervals) {
  const list = intervals.filter((i) => i.to > i.from).sort((a, b) => a.from - b.from);
  const times = [...new Set(list.flatMap((i) => [i.from, i.to]))].sort((a, b) => a - b);
  const out = [];
  let active = [];
  let next = 0;
  let holder = null;
  for (let t = 0; t < times.length - 1; t++) {
    const [from, to] = [times[t], times[t + 1]];
    while (next < list.length && list[next].from <= from) active.push(list[next++]);
    active = active.filter((i) => i.to > from);
    let best = null;
    for (const i of active) if (!best || rankOf(i) < rankOf(best)) best = i;
    // (of two equal ones the one that had the time keeps it)
    if (best && holder && active.includes(holder) && rankOf(holder) === rankOf(best)) best = holder;
    holder = best;
    const last = out.at(-1);
    if (last && last.source === best && last.to === from) last.to = to;
    else out.push({ from, to, source: best, kind: best?.kind });
  }
  for (const s of out) s.kind ??= s.to - s.from > PAUSE_OVER ? "pause" : "between";
  return out;
}

/** Counted milliseconds per kind; a pause isn't counted. */
export function splitOf(slices) {
  const ms = {};
  for (const s of slices) if (s.kind !== "pause") ms[s.kind] = (ms[s.kind] ?? 0) + (s.to - s.from);
  return ms;
}

const OWN_AT_LEAST = 60_000;
const OWN_SHARE = 0.02;
const SAME_ROW_UNDER = 60_000;
const NAMED_FROM = 20_000;
const FOLDED_FROM = 30_000;
const FOLDS = new Set(["model", "between"]);

/**
 * Slices → the steps of a task. A command gets its own row from the longer of 60 s and 2% of the counted time; everything between folds
 * into "model". → `[{ from, to, kind, runs, inside?, now? }]`.
 */
export function stepsOf(slices) {
  const counted = Object.values(splitOf(slices)).reduce((a, b) => a + b, 0);
  const min = Math.max(OWN_AT_LEAST, counted * OWN_SHARE);
  const rows = [];
  for (const { from, to, kind, now } of slices) {
    const own = now || kind === "pause" || (!FOLDS.has(kind) && to - from >= min);
    const last = rows.at(-1);
    if (!own) {
      const row = last?.folded ? last : rows[rows.push({ from, to, kind: "model", runs: 1, folded: true, inside: {} }) - 1];
      row.to = to;
      if (!FOLDS.has(kind)) row.inside[kind] = (row.inside[kind] ?? 0) + (to - from);
      continue;
    }
    const before = rows.at(-2);
    let row;
    if (kind !== "pause" && last?.kind === kind && !last.folded) row = last;
    else if (kind !== "pause" && last?.folded && before?.kind === kind && !before.folded && last.to - last.from < SAME_ROW_UNDER) {
      rows.pop();
      row = before;
    }
    if (row) {
      row.to = to;
      row.runs++;
    } else rows.push((row = { from, to, kind, runs: 1 }));
    if (now) row.now = true;
  }
  return rows
    .filter((r) => !r.folded || r.to - r.from >= FOLDED_FROM)
    .map(({ folded, inside, ...row }) => {
      const named = Object.entries(inside ?? {}).filter(([, ms]) => ms >= NAMED_FROM);
      return named.length ? { ...row, inside: Object.fromEntries(named) } : row;
    });
}
