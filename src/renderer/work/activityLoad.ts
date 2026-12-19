// Show all: the feed's pages (`work:activity`, newest first) read until the box says there is no more, as one list (UI build plan A2.2). The window is the box's own (at most seven days),
// so the loop ends; a box that answered the same cursor twice is broken, and says so instead of asking for ever.

import type { ActivityRow } from "../../shared/workTypes";
import { mergePages } from "./projectView";

const PAGE = 100;

export async function loadActivity(project: string, after: number): Promise<ActivityRow[]> {
  const pages: ActivityRow[][] = [];
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof window.api.workActivity>> = await window.api.workActivity({ project, after, limit: PAGE, ...(cursor ? { cursor } : {}) });
    if (page.nextCursor != null && page.nextCursor === cursor) throw new Error("The box sent the same page twice");
    pages.push(page.rows);
    cursor = page.nextCursor;
  } while (cursor);
  return mergePages(pages);
}
