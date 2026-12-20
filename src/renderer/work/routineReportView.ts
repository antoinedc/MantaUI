// What a routine run's report page says (work-modes routine report page; mockup C `proposal-c-report-page.html`): pure functions from a run to the words and states the page draws. No React here
// (the `chatUtils` rule), so every sentence is tested on its own. The old routine view (before #1990) had the same lines; they come back here with the same wording.

import type { ReportItem, ReportItemStatus, RoutineRun, RunRef } from "../../shared/routines";
import { formatTokenCount } from "../../shared/formatTokens.mjs";
import { clockHM, runDuration, triggerLabel } from "../routinesView";
import { dayLabel } from "./schedulesView";

/** What the page shows for a run: a report to read, a report that says nothing, or one line about what the run is doing or why it has no report. */
export type ReportState = "report" | "nothing" | "failed" | "running" | "needs" | "waiting" | "stopped" | "skipped";

/** A run with a report shows it whatever else happened to it; one that ended without a report says so (failed, timed out). */
export function reportState(run: Pick<RoutineRun, "status" | "report">): ReportState {
  if (run.report) return run.report.outcome === "findings" ? "report" : "nothing";
  switch (run.status) {
    case "failed":
    case "timed_out":
      return "failed";
    case "running":
      return "running";
    case "needs_input":
      return "needs";
    case "queued":
      return "waiting";
    case "cancelled":
      return "stopped";
    case "skipped":
      return "skipped";
    default:
      // done with no report: the box makes one for a run that never filed, so this is a box that didn't; the page says what it knows
      return "nothing";
  }
}

const at = (run: Pick<RoutineRun, "startedAt" | "queuedAt">) => run.startedAt ?? run.queuedAt;

/** "Today at 9:02", "Sat, Dec 19 at 9:01": when the run happened, in the system's locale (the Schedules page's own wording). */
export function runWhen(run: Pick<RoutineRun, "startedAt" | "queuedAt">, now: number, locale?: string): string {
  return `${dayLabel(at(run), now, "long", locale)} at ${clockHM(at(run))}`;
}

/**
 * The run line under the title: trigger · start · duration · tokens · model · notified or filed quietly. A run that is still going says how long it has been going; one still in line says so.
 * `model` is the words for the model that ran it (`projectView.modelText`: "Sonnet 5.5 (auto)", never "Auto"); none where the box doesn't know it.
 */
export function runLine(run: Pick<RoutineRun, "trigger" | "status" | "startedAt" | "endedAt" | "tokens" | "notifiedAt">, now: number, model: string | null = null): string[] {
  const trigger = triggerLabel(run.trigger);
  if (run.startedAt == null) return [trigger, "waiting in line"];
  const parts = [trigger, `started ${clockHM(run.startedAt)}`];
  // a run that is going says how long it has been going; one waiting for the person has been waiting, not running, so it says no duration
  if (run.status === "running") {
    parts.push(`running for ${runDuration(now - run.startedAt)}`);
    return model ? [...parts, model] : parts;
  }
  if (run.status === "needs_input") return model ? [...parts, model] : parts;
  if (run.endedAt != null) parts.push(runDuration(run.endedAt - run.startedAt));
  if (run.tokens != null) parts.push(`${formatTokenCount(run.tokens)} tokens`);
  if (model) parts.push(model);
  parts.push(run.notifiedAt != null ? `Notified you at ${clockHM(run.notifiedAt)}` : "Filed quietly");
  return parts;
}

/** The runs a "Replaces …" line names: all of them up to 4, else the first 3 and a count of the rest. */
export function replacesRefs(run: Pick<RoutineRun, "folds">): { shown: RunRef[]; more: number } {
  const folds = run.folds ?? [];
  return folds.length > 4 ? { shown: folds.slice(0, 3), more: folds.length - 3 } : { shown: folds, more: 0 };
}

/** "Memory updated · +3 lines": what the run added to the routine's memory; null when it added nothing. */
export function memoryLine(run: Pick<RoutineRun, "memoryDiff">): { text: string; added: string[] } | null {
  const added = run.memoryDiff?.added ?? [];
  return added.length === 0 ? null : { text: `Memory updated · +${added.length} ${added.length === 1 ? "line" : "lines"}`, added };
}

/** The sentence for a run that has no report and nothing running: why. */
export function noReportLine(run: Pick<RoutineRun, "status" | "error" | "notes">): string {
  switch (run.status) {
    case "failed":
    case "timed_out":
      return run.error ?? (run.status === "timed_out" ? "The run took too long and was stopped." : "The run didn’t finish.");
    case "queued":
      return "This run is waiting in line. It starts as soon as a slot is free.";
    case "cancelled":
      return "This run was stopped.";
    case "skipped":
      return run.notes[0] ?? "This slot was skipped.";
    default:
      return "";
  }
}

// ---- the problems -----------------------------------------------------------------------------------------------------------------------------------

export const ITEM_WORD: Record<ReportItemStatus, string> = { new: "New", "still-open": "Still open", resolved: "Resolved" };
const ORDER: ReportItemStatus[] = ["new", "still-open", "resolved"];

/** The problems the run listed, new first, then still open, then resolved (the box's own order within each). */
export function sortedItems(items: readonly ReportItem[] | undefined): ReportItem[] {
  return [...(items ?? [])].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
}

/** "2 new · 1 still open · 1 resolved": the counts of the heading; a status with none is left out. */
export function itemCounts(items: readonly ReportItem[] | undefined): string[] {
  return ORDER.map((s) => [s, (items ?? []).filter((i) => i.status === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${ITEM_WORD[s].toLowerCase()}`);
}
