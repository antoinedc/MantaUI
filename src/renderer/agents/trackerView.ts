// ===== The work tracker's words on the Fleet, Needs you and agent pages (docs/screens/tracker/design.md) =====
//
// Pure: every sentence the four tracker pieces draw is made here, so the wording is in one place and testable. The screens never show the
// words label, duty, workflow, category or config: the box's markers appear as "items marked “X”", and what an agent does as plain sentences.

import type { AgentTrackerLine, NeedsYouItemWait } from "../../shared/types";
import { updatedLabel } from "./fleetView";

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

/** Does the box send what the card needs to answer inline? A box that predates it sends none of it, and the card only opens the chat. */
export const isAnswerableWait = (w: NeedsYouItemWait): boolean => w.waitId != null && w.holdSeq != null && w.next != null;

/** Said first when a question the box keeps for itself came back to the user because Manta didn't settle it. */
export const AFTER_MANTA = "Manta couldn’t settle this on its own.";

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

export const itemWaitDismissed = (w: NeedsYouItemWait): string => `Dismissed. ${itemWaitNext(w).dismiss}`;

/** "Already settled: it was answered on your phone." — the box's reason, with one closing full stop. The box words it as a sentence ("It was answered on your phone"); after the colon it reads on, so its first letter drops (Manta's name keeps its capital). */
export const itemWaitSettled = (reason: string): string => `Already settled: ${reason.trim().replace(/\.+$/, "").replace(/^(?!Manta\b)([A-Z])/, (c) => c.toLowerCase())}.`;
