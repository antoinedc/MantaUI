// Home and the sidebar, as words and numbers (UI build plan rows 1–2; round 5 §2, round 9 §4). Pure: no DOM, no reads. The sentences come from
// src/shared/workWords.mjs, which the iOS app ports; this file only decides which of them Home shows and how a project's figures read.

import { cardLine, failedText, needsText } from "../../shared/workWords.mjs";
import type { WorkCounts, WorkHome, WorkStatusState } from "../../shared/workTypes";
import { timeText } from "./projectView";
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

/**
 * The lines under the greeting, as a short list (at most four): what needs you, what failed, what runs, what finished since you last looked. A line whose count is zero is not there,
 * so a quiet box has none.
 */
export function homeLede(home: Pick<WorkHome, "box">): string[] {
  const { needs, facts } = home.box;
  const lines: string[] = [];
  if (needs > 0) lines.push(needsText(needs));
  if (facts.failedOpen > 0) lines.push(failedText(facts.failedOpen));
  if (facts.running > 0) lines.push(`${facts.running} running`);
  if (facts.finishedSinceLook > 0) lines.push(`${facts.finishedSinceLook} finished since you last looked`);
  return lines;
}

const HOUR_MS = 3_600_000;

/**
 * When a project last finished something, from its 24-hour strip: the END of the last hour that has a finished run (the hour's start plus an hour), never later than `now`: "quiet since"
 * is when the last thing ended, not when its hour began (the strip's last bucket is the hour `now` is in). `null` when the strip is empty: `work:home` carries nothing older than that.
 * The strip counts every run that ended and wasn't lost (a failed or stopped one too): `work:home` doesn't say which finished well, so neither can this.
 */
export function lastActiveFromStrip(strip: ReadonlyArray<number>, now: number): number | null {
  const last = strip.reduce((at, n, i) => (n > 0 ? i : at), -1);
  if (last < 0) return null;
  const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  return Math.min(now, hourStart - (strip.length - 1 - last) * HOUR_MS + HOUR_MS);
}

type HomeProject = WorkHome["projects"][number];

/** How many hours ago the project's last finished run was, from its strip (0 = this hour); `null` when the strip is empty. Lower is more recent. */
function hoursSinceActive(strip: ReadonlyArray<number>): number | null {
  const last = strip.reduce((at, n, i) => (n > 0 ? i : at), -1);
  return last < 0 ? null : strip.length - 1 - last;
}

/** A project with a wait other than "the box is busy" (a plan limit, the background budget, a task that couldn't start) is blocked, as `cardLine` reads it. */
const isBlocked = (p: HomeProject) => p.status === "blocked" || p.facts.waits.some((w) => w.kind !== "slots");

/** The importance tier of a project's card: 0 needs you, 1 failed, 2 blocked, 3 running, 4 recently active, 5 quiet. */
function importanceTier(p: HomeProject): number {
  if (p.facts.needs > 0) return 0; // `needs` already counts the chats waiting for a permission
  if (p.facts.failedOpen > 0) return 1;
  if (isBlocked(p)) return 2;
  if (p.facts.running > 0) return 3;
  return hoursSinceActive(p.strip) != null ? 4 : 5;
}

const byName = (a: HomeProject, b: HomeProject) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.slug.localeCompare(b.slug);

/**
 * The slugs of Home's project cards, most important first: what needs you, then what failed, then what is blocked, then what runs (more running first), then what finished something most
 * recently (the latest hour with a finished run in the 24-hour strip), then the quiet ones. Within a tier, and for any tie, by name. A snapshot: Home takes it when it opens and keeps it
 * (`applyProjectOrder`), so a live update changes a card's words, never its place.
 */
export function orderProjects(projects: ReadonlyArray<HomeProject>): string[] {
  const rank = (p: HomeProject) => {
    const tier = importanceTier(p);
    // within a tier: running desc for the running tier, last activity (fewer hours ago first) for the recent tier; everything else is a tie
    const within = tier === 3 ? -p.facts.running : tier === 4 ? (hoursSinceActive(p.strip) ?? 0) : 0;
    return [tier, within] as const;
  };
  return [...projects]
    .sort((a, b) => {
      const [ta, wa] = rank(a);
      const [tb, wb] = rank(b);
      return ta - tb || wa - wb || byName(a, b);
    })
    .map((p) => p.slug);
}

/** The projects as `order` has them; a project the order doesn't know (it appeared after the snapshot) goes at the end, in the order the box sent it; one that is gone is just not there. */
export function applyProjectOrder<T extends { slug: string }>(projects: ReadonlyArray<T>, order: ReadonlyArray<string>): T[] {
  const at = new Map(order.map((slug, i) => [slug, i]));
  const rest = order.length;
  return projects.map((p, i) => [p, i] as const).sort(([a, i], [b, j]) => (at.get(a.slug) ?? rest) - (at.get(b.slug) ?? rest) || i - j).map(([p]) => p);
}

/** A project card's one line (the most relevant fact: failed, needs you, blocked, running, quiet). */
export function cardSentence(p: Pick<WorkHome["projects"][number], "facts" | "strip">, now: number): string {
  return cardLine(p.facts, { fmt: (ms) => timeText(ms, now), lastActiveAt: lastActiveFromStrip(p.strip, now) });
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
