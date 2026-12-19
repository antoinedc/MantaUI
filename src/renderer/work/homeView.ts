// Home and the sidebar, as words and numbers (UI build plan rows 1–2; round 5 §2, round 9 §4). Pure: no DOM, no reads. The sentences come from
// src/shared/workWords.mjs, which the iOS app ports; this file only decides which of them Home shows and how a project's figures read.

import { statusSentence } from "../../shared/workWords.mjs";
import type { SentenceFacts, WorkCounts, WorkHome, WorkStatusState } from "../../shared/workTypes";
import type { LogoState } from "./StatusLogo";

/** "Good morning" until noon, "Good afternoon" until six, then "Good evening" (the hour of this device). */
export function greeting(now: Date): string {
  const h = now.getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

/** A project's status as its logo (round 5 §1): needs you blue, failed red, blocked amber, on track blue and breathing, quiet grey. The logo's name is the state word. */
export function logoForStatus(status: WorkStatusState): LogoState {
  switch (status) {
    case "needs-you":
      return "you";
    case "failed":
      return "bad";
    case "blocked":
      return "wait";
    case "on-track":
      return "run";
    default:
      return "idle";
  }
}

const decisions = (n: number) => `${n} ${n === 1 ? "decision" : "decisions"}`;

/** "2 decisions on Envie need you." / "3 decisions need you." (several projects). Empty when nothing waits. */
export function needsClause(projects: ReadonlyArray<{ name: string; facts: Pick<SentenceFacts, "needs"> }>, total: number): string {
  const waiting = projects.filter((p) => p.facts.needs > 0);
  if (total <= 0) return "";
  if (waiting.length === 1 && waiting[0].facts.needs === total) return `${decisions(total)} on ${waiting[0].name} ${total === 1 ? "needs" : "need"} you.`;
  return `${decisions(total)} ${total === 1 ? "needs" : "need"} you.`;
}

/** Is there anything at all in these facts that a sentence would say? A quiet box says nothing (round 5 §2: absence is the calm state). */
export function isQuiet(f: SentenceFacts): boolean {
  return !(f.running > 0 || f.queued > 0 || (f.launchable ?? 0) > 0 || f.finishedSinceLook > 0 || f.failedOpen > 0 || f.waits.length > 0 || f.nextUp);
}

/** The line under the greeting: the box's status sentence, then who needs you. null when there is nothing to say. */
export function homeLede(home: Pick<WorkHome, "box" | "projects">, fmt?: (ms: number) => string): string | null {
  const needs = needsClause(home.projects, home.box.needs);
  if (isQuiet(home.box.facts) && !needs) return null;
  const sentence = isQuiet(home.box.facts) ? "" : statusSentence(home.box.facts, fmt);
  return [sentence, needs].filter(Boolean).join(" ");
}

/** A project card's sentence: its status sentence, nothing for a quiet project (its strip says the rest). */
export function cardSentence(facts: SentenceFacts, fmt?: (ms: number) => string): string | null {
  return isQuiet(facts) && facts.needs === 0 ? null : statusSentence(facts, fmt);
}

export type StripBar = { height: number; zero: boolean; now: boolean };

/** The 24-hour strip (round 5 §6, mockup `.strip`): a bar per hour, as tall as its share of the busiest hour (at least 18 %), a stub for an idle hour, the last one the gradient. */
export function stripBars(strip: ReadonlyArray<number>): StripBar[] {
  const max = Math.max(0, ...strip) || 1;
  const last = strip.length - 1;
  return strip.map((n, i) => ({ height: n ? Math.max(18, (n / max) * 100) : 8, zero: !n, now: !!n && i === last }));
}

/** The sidebar's badges and logos from `work:counts` (a badge is absent at 0). */
export type RailProject = { slug: string; name: string; logo: LogoState; needs: number; ready: number };

/**
 * One row per project, in the order Home lists them (`work:home`), with the figures of `work:counts`. A project the counts don't know yet has no badge and the
 * status of Home's read; a project only in the counts (not in Home's list) is not a row: the registry's list is the list.
 */
export function railProjects(home: WorkHome | null, counts: WorkCounts | null): RailProject[] {
  return (home?.projects ?? []).map((p) => {
    const c = counts?.projects[p.slug];
    return { slug: p.slug, name: p.name, logo: logoForStatus(c?.status ?? p.status), needs: c?.needs ?? 0, ready: c?.ready ?? 0 };
  });
}
