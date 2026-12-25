// The project page as words and rows (UI build plan rows 4–5, P2; round 6 §1–§2, round 9 §4, mockup `#project`). Pure: no DOM, no reads. The sentence and the Earlier lines are
// `src/shared/workWords.mjs`'s (the iOS app ports it); this file decides which rows the Activity draws and how each reads.

import { defaultClockFormat, defaultTimeFormat, earlierLines, failureReason, modelLabel, recoveryText, slotsText, statusSentence } from "../../shared/workWords.mjs";
import type { NeedsYou } from "../../shared/types";
import type { ActivityRow, FailureAction, NextRow, NowRow, StatusBlock, WorkProject, WorkStatusState } from "../../shared/workTypes";
import type { LogoState } from "./StatusLogo";

export { earlierLines, statusSentence };

// ---- the status pill ----------------------------------------------------------------------------------------------------------------------------------

export type PillTone = "you" | "bad" | "wait" | "ok" | "idle";

const decisions = (n: number) => `${n} ${n === 1 ? "decision" : "decisions"} ${n === 1 ? "needs" : "need"} you`;

/** The pill's words and colour (mockup `.pill`): needs you says how many, the others name the state. */
export function pillOf(status: StatusBlock): { tone: PillTone; label: string } {
  const needs = status.rule.find((r) => r.state === "needs-you")?.counts.needs ?? 0;
  switch (status.state) {
    case "needs-you":
      return { tone: "you", label: decisions(needs) };
    case "failed":
      return { tone: "bad", label: "Failed" };
    case "blocked":
      return { tone: "wait", label: "Blocked" };
    case "on-track":
      return { tone: "ok", label: "On track" };
    default:
      return { tone: "idle", label: "Quiet" };
  }
}

const RULE_WORDS: Record<WorkStatusState, [string, string]> = {
  "needs-you": ["Needs you", "Any open real question."],
  failed: ["Failed", "A run failed and nothing has picked it up."],
  blocked: ["Blocked", "Nothing is running and work waits on an outside limit."],
  "on-track": ["On track", "Work is running or queued."],
  quiet: ["Quiet", "None of the above."],
};

export type RuleRow = { state: WorkStatusState; name: string; when: string; figure: string; note: string | null; matched: boolean };

/** The pill's explanation table, one row per state of the box's `rule`, the matched row marked; the figures are this project's own counts. */
export function ruleRows(status: StatusBlock, recovery = false): RuleRow[] {
  return status.rule.filter((r) => !(recovery && r.state === "failed")).map(({ state, matched, counts: c }) => {
    const [name, words] = RULE_WORDS[state];
    const when = recovery && state === "on-track" ? "Work is running, recovering or queued." : words;
    let figure = "—";
    let note: string | null = null;
    if (state === "needs-you") figure = String(c.needs ?? 0);
    else if (state === "failed") figure = String(c.failed ?? 0);
    else if (state === "blocked") {
      figure = String(matched ? (c.waiting ?? 0) + (c.queued ?? 0) : 0);
      if (!matched && ((c.waiting ?? 0) > 0 || (c.queued ?? 0) > 0)) note = `${c.waiting ?? 0} wait, ${c.running ?? 0} run`;
    } else if (state === "on-track") figure = `${c.running ?? 0} running${(c.launchable ?? 0) > 0 ? `, ${c.launchable} ready to start` : ""}`;
    return { state, name, when, figure, note, matched };
  });
}

// ---- time, elapsed, models ------------------------------------------------------------------------------------------------------------------------------

/** "28 min", "1 h 12 min": how long something has been going (at least a minute). */
export function elapsedText(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** "22:58" for today, "Thu 22:58" for another day, in the system's locale. */
export function timeText(at: number, now: number): string {
  return new Date(at).toDateString() === new Date(now).toDateString() ? defaultClockFormat(at) : defaultTimeFormat(at);
}

/** The model's name from the client's catalogue (`provider/id` → name): a Map for `modelLabel`. */
export function catalogueOf(models: ReadonlyArray<{ providerID: string; id: string; name?: string }> | null): Map<string, string> {
  return new Map((models ?? []).filter((m) => m.name).map((m) => [`${m.providerID}/${m.id}`, m.name as string]));
}

/**
 * The model as a person reads it: the catalogue's name, with "(auto)" when Auto chose it ("Sonnet 5.5 (auto)"). Auto is a way of choosing, not a model, so a run whose model the box
 * doesn't know yet says nothing rather than "Auto".
 */
export function modelText(model: string | null | undefined, auto: boolean | undefined, catalogue: Map<string, string>): string | null {
  if (!model) return null;
  const name = modelLabel(model, catalogue);
  return auto ? `${name} (auto)` : name;
}

/** "dev · Sonnet 5.5": who and on what; nothing for a row with no agent, and no model part where none is known. */
export function whoLine(agent: string | null | undefined, model: string | null | undefined, catalogue: Map<string, string>, auto?: boolean): string | null {
  if (!agent) return null;
  return [agent, modelText(model, auto, catalogue)].filter(Boolean).join(" · ");
}

// ---- Activity rows ---------------------------------------------------------------------------------------------------------------------------------------

export type Phase = "earlier" | "now" | "next";

export type RowView = {
  key: string;
  phase: Phase;
  logo: LogoState;
  /** The task, when the row is about one: the row opens its panel. */
  number: number | null;
  /** What the panel is opened with (the item's id); null: nothing to open (a wait, a schedule). */
  item: string | null;
  title: string;
  sub: string | null;
  /** A failed task the box is recovering: `sub` is the words after "Recovering · ". */
  recovering?: boolean;
  /** The right column, first line: a time, or how long it has been running. */
  time: string;
  /** Its second line: "dev · Sonnet 5.5". */
  who: string | null;
  /** A failed run whose failure still stands: what the box offers on it (`actions`), with the raw reason (a lost login adds Reconnect) and the model (which login to fix). */
  failure?: { actions: FailureAction[]; endReason: string | null; model: string | null };
};

const lowerFirst = (s: string) => (s ? `${s[0].toLowerCase()}${s.slice(1)}` : s);

/** A running item is one row however many runs it has (the box groups them; `runs` only says how many). */
export function nowRowView(r: NowRow, now: number, catalogue: Map<string, string>): RowView {
  const sub = r.recovery ? recoveryText(r.recovery, (ms) => timeText(ms, now)) : [r.line ?? "Running", r.step ? `next: ${lowerFirst(r.step)}` : null].filter(Boolean).join(" · ");
  return { key: `now:${r.itemId}`, phase: "now", logo: "run", number: r.number, item: r.itemId, title: r.title, sub, time: elapsedText(now - r.startedAt), who: whoLine(r.agentName ?? r.agent, r.model, catalogue, r.auto), ...(r.recovery ? { recovering: true } : {}) };
}

const tasks = (n: number) => `${n} ${n === 1 ? "task" : "tasks"}`;

/** The words of a wait (the box sends facts, never a title: backend spec §3.2). The free-slot wait is `workWords`' one phrase, the same on a card and in the sentence. */
export function waitTitle(r: NextRow): string {
  const n = r.count ?? 0;
  const s = n === 1 ? "s" : "";
  if (r.waitKind === "plan") return `${tasks(n)} resume${s} when the ${r.provider || "provider"} plan resets`;
  if (r.waitKind === "budget") return `${tasks(n)} wait${s} for the background budget`;
  return slotsText(n);
}

const NEXT_RANK: Record<NextRow["kind"], number> = { queued: 0, wait: 1, open: 2, scheduled: 3 };

/** A queued task that waits for a free slot is the same thing as the box's "waiting for a free slot" count; only a task waiting for the tracker to start its step (`queuedFor: "start"`) is a row of its own. */
const waitsForSlot = (r: NextRow): boolean => r.kind === "queued" && r.queuedFor !== "start";

/**
 * Next in the order of backend spec §3.2: queued, waits, scheduled (the sort is stable inside each kind). An `open` row is never drawn: an open item with no step is nobody's next
 * (the box no longer sends it; an older box does). Tasks waiting for a free slot are ONE row, "N tasks waiting for a free slot (the box is busy)", whether the box listed them as queued
 * or as a wait: two rows for one thing ("1 task is queued", "10 tasks are waiting") read as two different states.
 */
export function nextRowViews(rows: ReadonlyArray<NextRow>, now: number, catalogue: Map<string, string>): RowView[] {
  const slotTasks = rows.filter(waitsForSlot).length + rows.filter((r) => r.kind === "wait" && r.waitKind === "slots").reduce((n, r) => n + (r.count ?? 0), 0);
  let slotRowSeen = false;
  const kept: NextRow[] = [];
  for (const r of rows) {
    if (r.kind === "open") continue;
    if (waitsForSlot(r) || (r.kind === "wait" && r.waitKind === "slots")) {
      if (slotRowSeen) continue;
      slotRowSeen = true;
      const at = r.kind === "wait" ? r.at : undefined;
      kept.push({ kind: "wait", title: "", waitKind: "slots", count: slotTasks, ...(at != null ? { at } : {}) });
      continue;
    }
    kept.push(r);
  }
  return kept
    .map((r, i) => ({ r, i }))
    .sort((a, b) => NEXT_RANK[a.r.kind] - NEXT_RANK[b.r.kind] || a.i - b.i)
    .map(({ r, i }): RowView => {
      const who = whoLine(r.agent, r.model, catalogue);
      const key = `next:${i}:${r.kind}:${r.itemId ?? r.title}`;
      if (r.kind === "wait") return { key, phase: "next", logo: "wait", number: null, item: null, title: waitTitle(r), sub: null, time: r.at != null ? timeText(r.at, now) : "", who };
      if (r.kind === "scheduled") return { key, phase: "next", logo: "queued", number: null, item: null, title: r.title, sub: "Scheduled", time: r.at != null ? timeText(r.at, now) : "", who };
      return { key, phase: "next", logo: "queued", number: r.number ?? null, item: r.itemId ?? null, title: r.title, sub: "Waiting to start", time: "", who };
    });
}

const RUN_END: Record<NonNullable<ActivityRow["status"]>, { logo: LogoState; sub: string }> = {
  done: { logo: "ok", sub: "Finished" },
  failed: { logo: "bad", sub: "Didn’t finish" },
  stopped: { logo: "queued", sub: "Stopped" },
};

/** One of the box's activity rows (`work:activity`) as an Earlier row. */
export function earlierRowView(r: ActivityRow, now: number, catalogue: Map<string, string>, recovery = false): RowView {
  let logo: LogoState = "ok";
  let sub: string | null = r.text ?? null;
  switch (r.kind) {
    case "shipped":
      sub = r.text ?? "Shipped";
      break;
    case "run-ended": {
      const end = RUN_END[r.status ?? "done"];
      logo = recovery && r.status === "failed" ? "queued" : end.logo; // recovery on: the history keeps the fact, in grey
      // a failed run says why in one plain sentence (the box's `text` is its raw end reason); the agent's own line when the reason isn't one the words know
      sub = r.status === "failed" ? failureReason(r.text, { durationMs: r.durationMs ?? null }) ?? end.sub : r.text ?? end.sub;
      break;
    }
    case "run-started":
      logo = "queued";
      sub = r.text ?? "Started";
      break;
    case "answered":
      logo = "you";
      sub = r.text ?? "Answered";
      break;
    case "asked":
      logo = "you";
      sub = r.text ?? "Asked you";
      break;
    case "request":
      logo = "you";
      sub = r.itemId ? `Became task #${r.number}` : r.text ?? null;
      break;
    case "created":
      logo = "queued";
      sub = "Added";
      break;
    case "closed":
      logo = r.status === "stopped" ? "queued" : "ok";
      sub = r.text ?? (r.status === "stopped" ? "Closed without finishing" : "Closed");
      break;
    case "artifact":
      sub = "Made something for you";
      break;
    case "check":
      logo = r.status === "failed" ? "bad" : "ok";
      sub = r.text ?? (r.status === "failed" ? "Didn’t finish" : "Ran");
      break;
  }
  return {
    key: `earlier:${activityKey(r)}`, phase: "earlier", logo, number: r.number ?? null, item: r.itemId ?? null, title: r.title, sub, time: timeText(r.at, now),
    who: whoLine(r.agentName ?? r.agent, r.model, catalogue, r.auto),
    ...(r.kind === "run-ended" && r.status === "failed" && r.actions?.length ? { failure: { actions: r.actions, endReason: r.text ?? null, model: r.model ?? null } } : {}),
  };
}

// ---- Show all ----------------------------------------------------------------------------------------------------------------------------------------------

/** What makes an activity row the same row when it comes twice (the feed shifts between two pages: a new event moves a boundary row onto the next page). */
export const activityKey = (r: ActivityRow): string => [r.at, r.kind, r.itemId ?? "", r.artifactId ?? "", r.requestId ?? "", r.title].join("|");

/** Pages of the feed (newest first, as the box sends them) as one list, oldest first (the story reads top to bottom into Now), with no row twice. */
export function mergePages(pages: ReadonlyArray<ReadonlyArray<ActivityRow>>): ActivityRow[] {
  const seen = new Set<string>();
  const out: ActivityRow[] = [];
  for (const page of pages) {
    for (const r of page) {
      const k = activityKey(r);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(r);
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

export type Range = "look" | "today" | "week";

const DAY = 86_400_000;

/** The start of the window a range shows (ms): since the last look (the box's own boundary), since midnight on this device, or seven days (the feed's longest window). */
export function rangeStart(range: Range, since: number | null, now: number): number {
  if (range === "today") return new Date(new Date(now).setHours(0, 0, 0, 0)).getTime();
  if (range === "week") return now - 7 * DAY;
  return since ?? now - DAY;
}

/** The options of the range select. The first says when the last look was: "Since you last looked · 21:40"; with no look on record the box falls back to a day. */
export function rangeOptions(project: Pick<WorkProject, "lastLookedAt" | "earlier">): Array<{ value: Range; label: string }> {
  const since = project.earlier?.since ?? project.lastLookedAt;
  return [
    { value: "look", label: project.lastLookedAt != null && since != null ? `Since you last looked · ${defaultClockFormat(since)}` : "Last 24 hours" },
    { value: "today", label: "Today" },
    { value: "week", label: "Last 7 days" },
  ];
}

// ---- Needs you inside a project ---------------------------------------------------------------------------------------------------------------------

/** The box's Needs-you read cut down to one project's: its tracker holds, its tasks' questions, the chats waiting for a permission, its changes and finished tasks. A question in an agent's own conversation belongs to no project. */
export function needsOfProject(needs: NeedsYou | null, slug: string): NeedsYou | null {
  if (!needs) return null;
  const itemWaits = (needs.itemWaits ?? []).filter((w) => w.project === slug || w.failure?.projects.includes(slug)); // one question over several projects shows on each
  const questions = needs.questions.filter((q) => q.project === slug);
  const changes = needs.changes.filter((c) => needs.changeProjects?.[c.id] === slug);
  const reviews = needs.reviews.filter((r) => r.project === slug);
  const chatPermissions = (needs.chatPermissions ?? []).filter((c) => c.project === slug);
  return { itemWaits, questions, chatQuestions: [], chatPermissions, changes, changeProjects: needs.changeProjects, reviews, count: itemWaits.length + questions.length + chatPermissions.length + changes.length + reviews.length };
}
