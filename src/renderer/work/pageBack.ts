// Where the back link of a run's report page leads: the page the person was on when they opened it ("← Home", "← Ronda"). Pure.

import type { PageBack, WmView } from "../shell/wmView";

/**
 * The link back to `view`, named by what it is. A conversation is the view `null` (the window that was in front). A schedule's own page (no run selected) is a page to come back to like any other:
 * `scheduleName` names it. A report page leads back to wherever IT came from (a report opened from another report goes back past it). `projectName` is the name of the project whose page `view` is.
 */
export function pageBack(view: WmView, projectName: string, scheduleName?: string): PageBack | undefined {
  if (view == null) return { label: "Conversation", view: null };
  switch (view.page) {
    case "home":
      return { label: "Home", view };
    case "project":
      return { label: projectName || view.slug, view };
    case "artifacts":
      return { label: "Artifacts", view };
    case "team":
    case "agent":
      return { label: "Team", view };
    case "schedules":
      return { label: "Schedules", view };
    case "schedule":
      return view.run ? view.back : { label: scheduleName || "Schedule", view };
  }
}
