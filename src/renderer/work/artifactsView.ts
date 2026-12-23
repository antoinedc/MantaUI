// The Artifacts screens as logic (UI build plan rows 9 and 10; round 7 §3.3, 7c; mockup `renderGlobal`). Pure: the filters, the chips and their counts, the day cards, the pages. The box does the
// filtering and counting (`artifacts:all {projects, kinds, before}` → rows, `nextCursor`, `counts`); this file says what to ask and how to draw the answer.

import type { ArtifactKind, ArtifactRow, ArtifactsAll } from "../../shared/workTypes";

export const KINDS: ReadonlyArray<ArtifactKind> = ["text", "link", "file", "report", "page"];
export const KIND_CHIP: Record<ArtifactKind, string> = { text: "Text", link: "Links", file: "Files", report: "Reports", page: "Pages" };

/** Chips within a group combine as "any of", the two groups as "and". An empty group is "All". */
export type Filter = { projects: ReadonlyArray<string>; kinds: ReadonlyArray<ArtifactKind> };
export const NO_FILTER: Filter = { projects: [], kinds: [] };
export const isFiltered = (f: Filter): boolean => f.projects.length > 0 || f.kinds.length > 0;

/** The chip pressed: in the group when it wasn't, out of it when it was. */
export const toggled = <T extends string>(group: ReadonlyArray<T>, value: T): T[] => (group.includes(value) ? group.filter((v) => v !== value) : [...group, value]);

/** `artifacts:all`'s input for a filter (a project's own tab is the same read with its one project). */
export function queryOf(f: Filter, before: string | null = null): { projects?: string[]; kinds?: ArtifactKind[]; before?: string } {
  return { ...(f.projects.length ? { projects: [...f.projects] } : {}), ...(f.kinds.length ? { kinds: [...f.kinds] } : {}), ...(before ? { before } : {}) };
}

export type Chip = { value: string; label: string; count: number; on: boolean };
const sum = (counts: Record<string, number>): number => Object.values(counts).reduce((n, c) => n + c, 0);

/** The Type row: All, then Text · Links · Files · Reports · Pages, each with the box's count (a kind with none counts 0 and stays, so it can be turned off). */
export function kindChips(byKind: Record<string, number>, on: ReadonlyArray<ArtifactKind>): Chip[] {
  // a kind the box doesn't count is a kind it can't filter (Pages, on a box from before pages): no chip for it
  return [{ value: "*", label: "All", count: sum(byKind), on: on.length === 0 }, ...KINDS.filter((k) => k !== "page" || byKind.page !== undefined || on.includes(k)).map((k) => ({ value: k, label: KIND_CHIP[k], count: byKind[k] ?? 0, on: on.includes(k) }))];
}

/** The Project row: All, then the projects by name, each with the box's count. A project that is pressed stays even when the box counts none of it. */
export function projectChips(byProject: Record<string, number>, on: ReadonlyArray<string>, name: (slug: string) => string): Chip[] {
  const slugs = [...new Set([...Object.keys(byProject), ...on])].sort((a, b) => name(a).localeCompare(name(b)));
  return [{ value: "*", label: "All", count: sum(byProject), on: on.length === 0 }, ...slugs.map((s) => ({ value: s, label: name(s), count: byProject[s] ?? 0, on: on.includes(s) }))];
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** "Today", "Yesterday", then the date in the system's own locale. */
export function dayLabel(at: number, now: number): string {
  const day = new Date(at).toDateString();
  if (day === new Date(now).toDateString()) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return day === yesterday.toDateString() ? "Yesterday" : dateFormat.format(at);
}

export type DayCard = { label: string; rows: ArtifactRow[] };

/** Newest first, one card per day (a day is the viewer's own). */
export function dayCards(rows: ReadonlyArray<ArtifactRow>, now: number): DayCard[] {
  const cards: DayCard[] = [];
  for (const row of [...rows].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))) {
    const label = dayLabel(row.createdAt, now);
    const last = cards.at(-1);
    if (last && last.label === label) last.rows.push(row);
    else cards.push({ label, rows: [row] });
  }
  return cards;
}

/** Pages in the order they were read (newest first), a row on two pages once: the first answer wins. */
export function mergePages(pages: ReadonlyArray<ReadonlyArray<ArtifactRow>>): ArtifactRow[] {
  const seen = new Set<string>();
  const out: ArtifactRow[] = [];
  for (const page of pages) {
    for (const row of page) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
  }
  return out;
}

/** The newest `pages` pages of a filter as one answer: the first page's counts, the rows of every page, and the cursor of the last. */
export async function loadArtifacts(f: Filter, pages: number): Promise<ArtifactsAll> {
  const got: ArtifactRow[][] = [];
  let first: ArtifactsAll | null = null;
  let cursor: string | null = null;
  for (let i = 0; i < pages; i++) {
    const page: ArtifactsAll = await window.api.artifactsAll(queryOf(f, cursor));
    if (page.nextCursor != null && page.nextCursor === cursor) throw new Error("The box sent the same page twice");
    first ??= page;
    got.push(page.rows);
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  const { counts, projectNames } = first as ArtifactsAll;
  return { rows: mergePages(got), nextCursor: cursor, counts, ...(projectNames ? { projectNames } : {}) };
}
