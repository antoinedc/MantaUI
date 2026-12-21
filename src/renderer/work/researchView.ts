// The words of a research report (HTML artifacts step 3, spec §4.B): the row's marker and the Read panel's "Research library" block. Pure.

import type { ArtifactResearch } from "../../shared/workTypes";

type Ok = Extract<ArtifactResearch, { state: "ok" }>;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The row's marker: "Research · 6 sources" ("Research" alone when the entry counted none). */
export function researchTag(research: { sourceCount: number }): string {
  return research.sourceCount > 0 ? `Research · ${plural(research.sourceCount, "source", "sources")}` : "Research";
}

/** "today" / "1 day old" / "3 days old": the entry's age as the library worked it out. */
export function ageText(ageDays: number): string {
  return ageDays <= 0 ? "today" : `${plural(ageDays, "day", "days")} old`;
}

/** The entry's line: "6 sources · 2 days old · checked by @tech-lead". */
export function entryMeta(e: Pick<Ok, "sourceCount" | "ageDays" | "checkedBy">): string {
  return [plural(e.sourceCount, "source", "sources"), ageText(e.ageDays), e.checkedBy ? `checked by @${e.checkedBy}` : ""].filter(Boolean).join(" · ");
}

const monthYear = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric", timeZone: "UTC" });

/** The site of a link without "www.": the text of a finding's link. "" when it has none. */
export function siteOf(url: string | null): string {
  if (!url) return "";
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

/** A finding's source line before its link: "The Pragmatic Engineer · Aug 2024" (the publisher when it has one; the date as month and year). */
export function findingSource(f: Ok["findings"][number]): string {
  const when = new Date(`${f.date}T00:00:00Z`);
  return [f.publisher ?? "", Number.isNaN(when.getTime()) ? f.date : monthYear.format(when)].filter(Boolean).join(" · ");
}
