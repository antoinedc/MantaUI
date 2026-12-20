// The tab each project's page was on when the person left it, so that coming back to a project (a rail row, a Home card) opens that tab and not the Overview. Kept in the app's own local UI-state
// storage (`localStorage`, like the Explorer's layout), one small record for all projects, so it also survives a restart. A project never opened has no entry: its Overview.
//
// Only a link that names a project and nothing else asks this. A link that names a tab or a target (a notification for a task, "Show where it started", "Open session", a Ready item) sets `wmView`
// itself and never reads it.

import type { ProjectTab } from "./wmView";

const KEY = "manta:wm:projectTabs";
const TABS: readonly ProjectTab[] = ["overview", "conversation", "artifacts", "sessions", "files"];

const read = (): Record<string, unknown> => {
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch (e) {
    console.warn("project tab memory: storage can't be read", e);
    return {};
  }
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch (e) {
    console.warn("project tab memory: the stored record isn't readable, starting again", e);
    return {};
  }
};

/** The tab `slug`'s page was on when it was left; Overview for a project never opened. */
export function rememberedTab(slug: string): ProjectTab {
  const t = read()[slug];
  return TABS.includes(t as ProjectTab) ? (t as ProjectTab) : "overview";
}

export function rememberTab(slug: string, tab: ProjectTab): void {
  const all = read();
  if (all[slug] === tab) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...all, [slug]: tab }));
  } catch (e) {
    console.warn("project tab memory: storage can't be written", e);
  }
}

/** Forget the tabs of projects that are not in `slugs` (the box's list of projects): a removed project keeps nothing. */
export function forgetTabsExcept(slugs: readonly string[]): void {
  const all = read();
  const kept = Object.fromEntries(Object.entries(all).filter(([slug]) => slugs.includes(slug)));
  if (Object.keys(kept).length === Object.keys(all).length) return;
  try {
    localStorage.setItem(KEY, JSON.stringify(kept));
  } catch (e) {
    console.warn("project tab memory: storage can't be written", e);
  }
}
