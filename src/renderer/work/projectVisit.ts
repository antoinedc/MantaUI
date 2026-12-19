// A visit to a project's page (UI build plan A2.3): from opening the page until it is left for something that isn't the project's page. Moving between the project's tabs is not leaving it, so what a
// visit holds outlives the Overview, which is drawn only while its tab is showing:
//   - `lookedSent`: the project was marked as looked at (once per visit);
//   - `earlier`: Earlier as it was until then. The box moves its own boundary the moment the mark is written, and the page keeps the one the person came in with.
// `useWmProject` ends the visit when the page is left.

import type { WorkProject } from "../../shared/workTypes";

export type Visit = { lookedSent: boolean; earlier: WorkProject["earlier"] | undefined };

const visits = new Map<string, Visit>();

export function visitOf(slug: string): Visit {
  let v = visits.get(slug);
  if (!v) {
    v = { lookedSent: false, earlier: undefined };
    visits.set(slug, v);
  }
  return v;
}

export const endVisit = (slug: string): void => void visits.delete(slug);
