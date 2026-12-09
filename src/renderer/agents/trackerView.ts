// ===== The work tracker's words on the Fleet, Needs you and agent pages (docs/screens/tracker/design.md) =====
//
// Pure: every sentence the four tracker pieces draw is made here, so the wording is in one place and testable. The screens never show the
// words label, duty, workflow, category or config: the box's markers appear as "items marked “X”", and what an agent does as plain sentences.

import type { AgentTrackerLine, FleetBudgetPause, FleetProjectWork, FleetTask, NeedsYouItemWait } from "../../shared/types";
import { formatResumes, pausedCopy } from "../backgroundWorkFormat";

// ---- the work items of a project (docs/screens/fleet-tracker-counts/) ----

export type WorkDot = "run" | "halted" | "ok" | "idle" | "default" | "att";
/** One part of the counts line. `n` is null for "Nothing running", which is a state and has no number. */
export type WorkPart = { dot: WorkDot; n: number | null; word: string };
/** One row of the opened details: what the state is, how many, and the one sentence that says why, until when and who acts. */
export type WorkRow = { dot: WorkDot; title: string; n: number; text: string; ids: string | null };
/** What the sentences need beyond the counts: the box's pause (from the Fleet read) and whether its task slots are all taken. */
export type WorkContext = { budget: FleetBudgetPause | null | undefined; full: boolean; cap: number; now: number };

const sum = (list: ReadonlyArray<{ count: number }>) => list.reduce((n, x) => n + x.count, 0);
const count = (n: unknown): number => Math.max(0, Math.floor(Number(n) || 0));
const capital = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);

/** Open items that are not waiting on the user: what "Nothing running" is about. */
const openOf = (w: FleetProjectWork) => count(w.running) + count(w.waiting) + sum(w.manta) + count(w.noNext) + count(w.toDo);

/**
 * The counts line of a project, from facts: running · waiting · the project's own markers for Manta's steps · no next step · to do. A part with
 * zero is left out. One exception: "Nothing running" says so when items are open and nothing runs (`nothingRunning`: false while background work
 * is paused, and on a Quiet row, where the line at the top of the page or the row itself already says it). Items waiting on the user are said by the decision card and the opened details; they
 * are a part of the line only when they are all there is.
 */
export function workItemParts(work: FleetProjectWork | null | undefined, { nothingRunning }: { nothingRunning: boolean }): WorkPart[] {
  if (!work) return [];
  const parts: WorkPart[] = [];
  if (count(work.running) > 0) parts.push({ dot: "run", n: count(work.running), word: "running" });
  else if (openOf(work) > 0 && nothingRunning) parts.push({ dot: "default", n: null, word: "Nothing running" });
  if (count(work.waiting) > 0) parts.push({ dot: "halted", n: count(work.waiting), word: "waiting" });
  for (const m of work.manta ?? []) if (count(m.count) > 0) parts.push({ dot: "ok", n: count(m.count), word: m.label });
  if (count(work.noNext) > 0) parts.push({ dot: "idle", n: count(work.noNext), word: "no next step" });
  if (count(work.toDo) > 0) parts.push({ dot: "default", n: count(work.toDo), word: "to do" });
  if (parts.length === 0 && count(work.you) > 0) parts.push({ dot: "att", n: count(work.you), word: "waiting on you" });
  return parts;
}

/** The line as one sentence for a screen reader and a tooltip: "2 running, 1 waiting". */
export const workPartsText = (parts: ReadonlyArray<WorkPart>): string => parts.map((p) => (p.n == null ? p.word : `${p.n} ${p.word}`)).join(", ");

/** The project has had work items and none is open now: "No open work items". */
export const noOpenWorkItems = (work: FleetProjectWork | null | undefined): boolean => !!work && openOf(work) === 0 && count(work.you) === 0;

const marksText = (marks: ReadonlyArray<{ label: string; count: number }>) => marks.map((m) => `${m.count} marked “${m.label}”`).join(", ");
/** "#4, #9, #12 and 3 more": at most four numbers, then how many more (the box sends the first four). */
export function itemNumbersText(numbers: ReadonlyArray<number>, total: number): string | null {
  if (numbers.length === 0) return null;
  const shown = numbers.slice(0, 4).map((n) => `#${n}`).join(", ");
  return total > numbers.length ? `${shown} and ${total - numbers.length} more` : shown;
}

/** When the pause ends, in the user's own words: "it resumes at 14:00" ("" when the box doesn't know). */
const resumesText = (b: FleetBudgetPause, now: number): string => {
  const at = formatResumes(b.paused.resumesAt, now);
  return at ? `it resumes ${at}` : "";
};

/** Why the items that wait do, said once for the project: the pause of background work (with when it ends), the full task slots, or just that they haven't started. */
function waitingSentence(w: FleetProjectWork, ctx: WorkContext): string {
  const waiting = count(w.waiting);
  const held = ctx.budget ? Math.min(waiting, count(w.waitingBackground)) : 0;
  const sentences: string[] = [];
  if (held > 0 && ctx.budget) {
    const resumes = resumesText(ctx.budget, ctx.now);
    sentences.push(`${held === waiting ? "Paused" : `${held} of them paused`} with all background work${resumes ? `; ${resumes}` : ""}.`);
  }
  // a fact about the box, not a promise about an item: nothing says which waiting item a freed slot would go to
  if (ctx.full && waiting > held) sentences.push(`All ${ctx.cap} task slots are in use right now.`);
  if (sentences.length === 0) sentences.push("Waiting to start.");
  const marks = (w.waitingMarks ?? []).filter((m) => count(m.count) > 0);
  if (marks.length > 0) sentences.push(`Includes ${marksText(marks)}.`);
  return sentences.join(" ");
}

/**
 * Why an item has no next step, and who acts. Manta picks one only for the items the box has queued for its sorter (`sorting`): a step that
 * ended before sorting came back is left as it was, so it is not promised anything. Nothing is asked of the user either way.
 */
function noNextSentence(n: number, sorting: number): string {
  const ended = `${n === 1 ? "Its" : "Their"} last step ended without a next one.`;
  if (sorting === 0) return ended;
  if (sorting === n) return `${ended} Manta picks one${n === 1 ? "" : " for each"}; nothing is needed from you.`;
  return `${ended} Manta picks one for ${sorting} of them.`;
}

/** The opened details: one row per state that is not zero, one sentence each. */
export function workItemRows(work: FleetProjectWork | null | undefined, ctx: WorkContext): WorkRow[] {
  if (!work) return [];
  const rows: WorkRow[] = [];
  const paused = !!ctx.budget;
  const row = (dot: WorkDot, title: string, n: number, text: string, ids: string | null = null) => rows.push({ dot, title, n, text, ids });
  if (count(work.running) > 0) row("run", "Running", count(work.running), "Shown under Working now.");
  if (count(work.waiting) > 0) row("halted", "Waiting to start", count(work.waiting), waitingSentence(work, ctx));
  for (const m of work.manta ?? []) if (count(m.count) > 0) row("ok", capital(m.label), count(m.count), `Marked “${m.label}”. Manta does this step itself.`);
  if (count(work.noNext) > 0) {
    const n = count(work.noNext);
    row("idle", "No next step", n, noNextSentence(n, Math.min(n, count(work.noNextSorting))), itemNumbersText(work.noNextItems ?? [], n));
  }
  if (count(work.toDo) > 0) row("default", "To do", count(work.toDo), paused ? "Not sorted yet; sorting waits too." : "Not sorted yet. Manta sorts new items on its next pass.");
  if (count(work.you) > 0) row("att", "Waiting on you", count(work.you), "Shown in this project’s decision card.");
  return rows;
}

/** The status of a project's work that nothing is doing: why "Nobody is working on X right now" has a reason, or null. */
export function idleBecausePaused(work: FleetProjectWork | null | undefined, ctx: Pick<WorkContext, "budget" | "now">): string | null {
  if (!ctx.budget || !work || count(work.waitingBackground) === 0) return null;
  const resumes = resumesText(ctx.budget, ctx.now);
  return `background work is paused${resumes ? `; ${resumes}` : ""}.`;
}

/**
 * The one line at the top of the page when background work is paused: the box's own sentence for the reason (the Settings wording, with "It"
 * for who waits), after "Background work is paused.", and what that holds back. `null`: nothing is paused.
 */
export function budgetLine(budget: FleetBudgetPause | null | undefined, now: number): { lead: string; text: string } | null {
  if (!budget) return null;
  const off = budget.paused.reason === "off";
  const reason = off ? "" : pausedCopy(budget.paused, { plan: budget.plan ?? null, dailyCapUsd: budget.dailyCapUsd, now, subject: "It" });
  // "default": the copy for a reason this client doesn't know is just "It is paused.", which the lead already says
  const known = reason && reason !== "It is paused.";
  const holds = `${off ? "While it is off" : "Until then"}, work items that agents and routines filed don’t start, and new ones aren’t sorted, in any project.`;
  return { lead: off ? "Background work is off." : "Background work is paused.", text: [known ? reason : "", holds].filter(Boolean).join(" ") };
}

/** The line under a running row ("For #14 · Second confirmation email"): just "For #14" when the task is titled as its item is. */
export function itemLineOf(task: Pick<FleetTask, "item" | "title">): { number: number; title: string | null } | null {
  const item = task.item;
  if (!item || !Number.isFinite(item.number)) return null;
  const same = String(item.title ?? "").trim().toLowerCase() === String(task.title ?? "").trim().toLowerCase();
  return { number: item.number, title: same || !String(item.title ?? "").trim() ? null : String(item.title).trim() };
}

/** "Ronda" / "Ronda and MantaUI" / "Ronda, MantaUI and Capo" / "MantaUI, Capo and 2 more" (the whole list is `full`, for a tooltip). */
export function projectList(names: ReadonlyArray<string>): { text: string; full: string | null } {
  const list = [...names];
  if (list.length <= 1) return { text: list[0] ?? "", full: null };
  if (list.length === 2) return { text: `${list[0]} and ${list[1]}`, full: null };
  if (list.length === 3) return { text: `${list[0]}, ${list[1]} and ${list[2]}`, full: null };
  return { text: `${list[0]}, ${list[1]} and ${list.length - 2} more`, full: `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}` };
}

const sameSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((x) => b.includes(x));

/** The agent page's one line, or null when the agent does nothing in the tracker. `full`: every project, when a list was cut. */
export function trackerLineText(line: AgentTrackerLine | null | undefined): { text: string; full: string | null } | null {
  if (!line) return null;
  const parts: string[] = [];
  const fulls: string[] = [];
  const where = (names: ReadonlyArray<string>) => {
    const p = projectList(names);
    if (p.full) fulls.push(p.full);
    return p.text;
  };
  const both = line.sort.length > 0 && sameSet(line.sort, line.chase);
  if (both) parts.push(`sorts new items and chases stuck ones in ${where(line.sort)}`);
  else {
    if (line.sort.length > 0) parts.push(`sorts new items in ${where(line.sort)}`);
    if (line.chase.length > 0) parts.push(`chases stuck items in ${where(line.chase)}`);
  }
  for (const h of line.handle) if (h.projects.length > 0) parts.push(`takes items marked “${h.label}” in ${where(h.projects)}`);
  if (parts.length === 0) return null;
  return { text: `In the tracker: ${parts.join("; ")}.`, full: fulls.length > 0 ? fulls.join("; ") : null };
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Tuesday" within the last 6 days, else "3 Dec" (box-local day names, in the renderer's own time zone). */
export function sinceWhen(at: number, now: number): string {
  const d = new Date(at);
  if (!Number.isFinite(at) || Number.isNaN(d.getTime())) return "a while ago";
  const startOfDay = (t: Date) => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  const days = Math.round((startOfDay(new Date(now)) - startOfDay(d)) / 86_400_000);
  return days >= 0 && days <= 6 ? WEEKDAYS[d.getDay()] : `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

const join = (...sentences: Array<string | null | undefined>) => sentences.map((s) => (s ?? "").trim()).filter(Boolean).join(" ");

/**
 * What one question the tracker holds for the user says: the phrase after "Manta" on the who-line, and the paragraph (what happened, the
 * box's or model's own sentence as given, what the user can tell Manta). An unknown reason (a newer box) says only its own sentence.
 */
export function itemWaitWords(w: NeedsYouItemWait, now: number): { who: string; lead: string } {
  const text = (w.text ?? "").trim();
  switch (w.reason) {
    case "user-visible":
      return { who: "needs your OK", lead: join("This changes what people see, so Manta wants your OK before it goes ahead.", text) };
    case "scope":
      return { who: "needs your OK", lead: join("Manta wants your OK on what this should cover.", text) };
    case "priority":
      return { who: "needs your OK", lead: join("Manta wants your OK on how urgent this is.", text) };
    case "no-handler":
      return { who: "can’t find anyone for the next step", lead: join(w.subject ? `Nobody in this project takes items marked “${w.subject}”, so this can’t move on.` : "Nobody in this project can take the next step, so this can’t move on.", text, "Tell Manta who should, or to skip that step.") };
    case "label-repeat":
      return { who: "stopped it after three rounds", lead: join(`This has gone back to ${w.subject ? `“${w.subject}”` : "the same step"} three times, so Manta stopped it here instead of going round again.`, text, "Tell Manta whether to try once more, change the plan or drop it.") };
    case "no-next-label":
      return { who: "doesn’t know the next step", lead: join(`${w.subject || "The agent"} finished its part without saying what comes next.`, text, "Tell Manta the next step, or that this is done.") };
    case "stuck":
      return { who: "found it stuck", lead: join(`Nothing has moved since ${sinceWhen(w.progressAt ?? w.since, now)}, and two reminders didn’t change that.`, text, "Tell Manta whether to hand it to someone else, change it or drop it.") };
    case "no-project":
      return { who: "doesn’t know which project this is for", lead: join("Manta couldn’t tell which project this belongs to.", text, "Tell Manta where it goes.") };
    case "duty-conflict": {
      const chase = w.duty === "chase";
      const names = w.agentNames ?? [];
      const both = names.length === 2 ? `${names[0]} and ${names[1]}` : names.join(", ");
      return {
        who: chase ? "needs you to choose who chases" : "needs you to choose who sorts",
        lead: join(`${both || "Two agents"} can both ${chase ? "chase this project’s stuck items" : "sort this project’s new items"}.`, `Manta ${chase ? "chases" : "sorts"} them until you choose.`),
      };
    }
    default:
      return { who: "needs your OK", lead: text };
  }
}
