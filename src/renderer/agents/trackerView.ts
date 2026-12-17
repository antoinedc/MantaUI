// ===== The work tracker's words on the Fleet, Needs you and agent pages (docs/screens/tracker/design.md) =====
//
// Pure: every sentence the four tracker pieces draw is made here, so the wording is in one place and testable. The screens never show the
// words label, duty, workflow, category or config: the box's markers appear as "items marked “X”", and what an agent does as plain sentences.

import type { AgentTrackerLine, FleetBudgetPause, FleetProjectWork, FleetTask, NeedsYouItemWait, TrackerItemEvent, TrackerItemView } from "../../shared/types";
import { formatResumes, pausedCopy } from "../backgroundWorkFormat";
import { updatedLabel } from "./fleetView";

// ---- the pause of background work, in Fleet's words ----

/** What the sentences need: the box's pause (from the Fleet read) and now. */
export type WorkContext = { budget: FleetBudgetPause | null | undefined; now: number };

const count = (n: unknown): number => Math.max(0, Math.floor(Number(n) || 0));

/** When the pause ends, in the user's own words: "it resumes at 14:00" ("" when the box doesn't know). */
const resumesText = (b: FleetBudgetPause, now: number): string => {
  const at = formatResumes(b.paused.resumesAt, now);
  return at ? `it resumes ${at}` : "";
};

/** The status of a project's work that nothing is doing: why "Nobody is working on X right now" has a reason, or null. */
export function idleBecausePaused(work: FleetProjectWork | null | undefined, ctx: WorkContext): string | null {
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

/** "Mon 21 Dec 23:02", in the viewer's own time zone. */
function limitTime(ms: number): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month} ${p.hour}:${p.minute}`;
}

const WAIT_WORDS: Record<string, string> = { budget: "background budget", slots: "all task slots busy", disk: "the box’s disk is full" };
/**
 * How long the longest-waiting queued task of a project has waited and why, in one phrase: "14 h — background budget". null until it has
 * waited an hour (a refusal that clears itself in minutes is not news) or when the box doesn't say.
 */
export function waitingPhrase(work: FleetProjectWork | null | undefined, now: number): string | null {
  const w = work?.oldestWait;
  if (!w || !Number.isFinite(w.since)) return null;
  // a plan at its limit has a known end: say it, however short the wait so far ("until Mon 21 Dec 23:02 — Codex plan limit")
  if (w.kind === "limit" && Number.isFinite(w.until) && w.label) return `until ${limitTime(w.until as number)} — ${w.label} plan limit`;
  const hours = Math.floor((now - w.since) / 3_600_000);
  // a full disk doesn't clear by waiting: it is news at once, unlike a refusal that clears itself in minutes
  if (hours < 1) return w.kind === "disk" ? WAIT_WORDS.disk : null;
  const waited = hours >= 48 ? `${Math.floor(hours / 24)} days` : `${hours} h`;
  return `${waited} — ${WAIT_WORDS[w.kind] ?? "couldn’t start"}`;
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

/** Does the box send what the card needs to answer inline? A box that predates it sends none of it, and the card only opens the chat. */
export const isAnswerableWait = (w: NeedsYouItemWait): boolean => w.waitId != null && w.holdSeq != null && w.next != null;

/**
 * What one question the tracker holds for the user says: the phrase after "Manta" on the who-line, and the paragraph (what happened, the
 * box's or model's own sentence as given). On a card that can be answered the question has its own place, so the lead leaves out the
 * sentence that told the user what to say to Manta, and the model's sentence when the question already is that sentence. An unknown reason
 * (a newer box) says only its own sentence.
 */
export function itemWaitWords(w: NeedsYouItemWait, now: number): { who: string; lead: string } {
  const words = reasonWords(w, now);
  return w.afterManta ? { ...words, lead: join(AFTER_MANTA, words.lead) } : words;
}

/** Said first when a question the box keeps for itself came back to the user because Manta didn't settle it. */
export const AFTER_MANTA = "Manta couldn’t settle this on its own.";

function reasonWords(w: NeedsYouItemWait, now: number): { who: string; lead: string } {
  const inline = isAnswerableWait(w);
  // the model's own sentence is the question on an inline card: not said twice
  const text = inline && (w.question ?? "").trim() === (w.text ?? "").trim() ? "" : (w.text ?? "").trim();
  const tell = (sentence: string) => (inline ? "" : sentence);
  switch (w.reason) {
    case "user-visible":
      return { who: "needs your OK", lead: join("This changes what people see, so Manta wants your OK before it goes ahead.", text) };
    case "scope":
      return { who: "needs your OK", lead: join("Manta wants your OK on what this should cover.", text) };
    case "priority":
      return { who: "needs your OK", lead: join("Manta wants your OK on how urgent this is.", text) };
    case "no-handler":
      return { who: "can’t find anyone for the next step", lead: join(w.subject ? `Nobody in this project takes items marked “${w.subject}”, so this can’t move on.` : "Nobody in this project can take the next step, so this can’t move on.", text, tell("Tell Manta who should, or to skip that step.")) };
    case "label-repeat":
      return { who: "stopped it after three rounds", lead: join(`This has gone back to ${w.subject ? `“${w.subject}”` : "the same step"} three times, so Manta stopped it here instead of going round again.`, text, tell("Tell Manta whether to try once more, change the plan or drop it.")) };
    case "no-next-label":
      return { who: "doesn’t know the next step", lead: join(`${w.subject || "The agent"} finished its part without saying what comes next.`, text, tell("Tell Manta the next step, or that this is done.")) };
    case "stuck":
      return { who: "found it stuck", lead: join(`Nothing has moved since ${sinceWhen(w.progressAt ?? w.since, now)}, and two reminders didn’t change that.`, text, tell("Tell Manta whether to hand it to someone else, change it or drop it.")) };
    case "no-project":
      return { who: "doesn’t know which project this is for", lead: join("Manta couldn’t tell which project this belongs to.", text, tell("Tell Manta where it goes.")) };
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

// ---- the card's own words (design note 2026-12-14-needs-you-answer-inline-design §2) ----

/** The question for a reason the screen words itself (the box sends `question: ""`). */
const BOX_QUESTIONS: Record<string, (w: NeedsYouItemWait) => string> = {
  "no-handler": () => "Who should take the next step, or should Manta skip it?",
  "label-repeat": () => "Try once more, change the plan, or drop it?",
  "no-next-label": () => "What’s the next step, or is this done?",
  stuck: () => "Hand it to someone else, change it, or drop it?",
  "no-project": () => "Which project is this for?",
  "duty-conflict": (w) => (w.duty === "chase" ? "Who should chase this project’s stuck items?" : "Who should sort this project’s new items?"),
};

/** The one sentence the card asks: the box's `question`, else the screen's own for the reason, else whatever the box gave. */
export function itemWaitQuestion(w: NeedsYouItemWait): string {
  return (w.question ?? "").trim() || BOX_QUESTIONS[w.reason]?.(w) || (w.text ?? "").trim() || w.title;
}

/** "Asked 2 days ago", then what the re-checks say: "· still relevant, checked 2 hours ago", or "· still open" once the box stopped checking. */
export function itemWaitAge(w: NeedsYouItemWait, now: number): string {
  const asked = updatedLabel(w.since, now).replace(/^Updated /, "Asked ");
  const refreshes = w.refreshes ?? 0;
  if (refreshes < 1) return asked;
  const surfaced = w.surfacedAt ?? w.since;
  if (refreshes >= 2 && now - surfaced >= DAY_MS) return `${asked} · still open`;
  return `${asked} · still relevant, checked ${updatedLabel(surfaced, now).replace(/^Updated /, "")}`;
}

const DAY_MS = 86_400_000;

/** A question the box re-checked in the last day goes first in its project; everything else keeps its place. */
export const isRecentlyRefreshed = (w: NeedsYouItemWait, now: number): boolean => (w.refreshes ?? 0) >= 1 && now - (w.surfacedAt ?? w.since) < DAY_MS;

/** What an answer and a dismissal lead to, said before the press. */
export function itemWaitNext(w: NeedsYouItemWait): { answer: string; dismiss: string } {
  const next = w.next ?? { kind: "sorter" as const };
  const agent = next.agentName || "The agent";
  switch (next.kind) {
    case "resume":
      // a dismissed question the handler asked is not asked again and its step is not done again: the item goes to the sorter; a queued task simply starts
      return { answer: `${agent} picks this up again with your answer.`, dismiss: next.how === "round" ? `${agent} doesn’t pick it up again. Manta picks the next step without asking this again.` : `${agent}’s step continues without this question.` };
    case "manta-step":
      return { answer: `Manta acts on your answer for “${next.step ?? "this step"}”.`, dismiss: `“${next.step ?? "this step"}” is closed without acting.` };
    case "apply":
      return w.reason === "duty-conflict"
        ? { answer: `The agent you choose ${w.duty === "chase" ? "chases" : "sorts"} them from now on.`, dismiss: "Manta keeps doing it." }
        : { answer: "The item moves to the project you choose, right away.", dismiss: "The item is dropped." };
    default:
      return { answer: "Manta picks the next step with your answer.", dismiss: "Manta picks the next step without asking this again." };
  }
}

/** The row left after an answer: what was sent, and what it leads to (an applied choice says what is now true). */
export function itemWaitAnswered(w: NeedsYouItemWait, shown: string): string {
  const said = `Answer sent: “${shown}”.`;
  if (w.next?.kind === "apply") {
    return w.reason === "duty-conflict" ? `${said} ${shown} ${w.duty === "chase" ? "chases" : "sorts"} them from now on.` : `${said} The item is now in ${shown}.`;
  }
  return `${said} ${itemWaitNext(w).answer}`;
}

export const itemWaitDismissed = (w: NeedsYouItemWait): string => `Dismissed. ${itemWaitNext(w).dismiss}`;

/** "Already settled: it was answered on your phone." — the box's reason, with one closing full stop. The box words it as a sentence ("It was answered on your phone"); after the colon it reads on, so its first letter drops (Manta's name keeps its capital). */
export const itemWaitSettled = (reason: string): string => `Already settled: ${reason.trim().replace(/\.+$/, "").replace(/^(?!Manta\b)([A-Z])/, (c) => c.toLowerCase())}.`;

// ---- View item ----

const STATE_WORDS: Record<TrackerItemView["state"], string> = { open: "Open", active: "In progress", done: "Done", dropped: "Dropped" };
export const itemStateWords = (state: string): string => STATE_WORDS[state as TrackerItemView["state"]] ?? "Open";

/** "11 Dec, 14:05", in the renderer's own time zone. */
export function eventTime(at: number): string {
  const d = new Date(at);
  if (!Number.isFinite(at) || Number.isNaN(d.getTime())) return "";
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** One event of an item's history in plain words. A kind this client doesn't know reads "Updated." */
export function itemEventWords(e: TrackerItemEvent): string {
  const who = e.who === "you" ? "You" : e.who === "agent" ? e.agentName || "An agent" : "Manta";
  const colon = (s?: string) => (s ? `: ${s}` : "");
  const step = e.step ? `“${e.step}”` : "the step";
  switch (e.kind) {
    case "held":
      return `${who} asked you: “${e.note ?? ""}”`;
    case "answered": {
      // `by` says who settled it (the user's own answer or dismissal, the box's facts, the model's re-check, Manta's sorter); a box that sends no `by` says it in `who`
      const by = e.by ?? (e.who === "you" ? "you" : e.who === "box" ? "facts" : "sorter");
      if (by === "you") return e.dismissed ? "You dismissed the question." : e.answer ? `You answered: “${e.answer}”` : "You answered the question.";
      if (by === "recheck") return `The question expired${colon(e.why)}`;
      if (by === "sorter") return `Manta settled the question${colon(e.why)}`;
      if (by === "manta") return `Answered by Manta (your settings)${colon(e.why)}`;
      return `The question was settled on its own${colon(e.why)}`;
    }
    case "settle-undone":
      return "You asked to be asked this question instead.";
    case "refreshed":
      return `Manta checked the question: still relevant.${e.why ? ` ${e.why}` : ""}`;
    case "label-added":
      return `${who} added the step ${step}${e.agentName ? ` for ${e.agentName}` : ""}.`;
    case "label-removed":
      return `The step ${step} was closed${colon(e.note)}.`;
    case "work-started":
      return `${e.agentName || "An agent"} started work on ${step}.`;
    case "work-ended":
      return `${e.agentName || "An agent"} finished work on ${step}${colon(e.note)}`;
    case "commented":
      return `${who} commented${colon(e.note)}`;
    case "state-set":
      return `${who} changed its state${colon(e.note)}.`;
    case "merged":
      return `Merged into another item${colon(e.note)}.`;
    case "shipped":
      return `Shipped${colon(e.note)}.`;
    default:
      return "Updated.";
  }
}
