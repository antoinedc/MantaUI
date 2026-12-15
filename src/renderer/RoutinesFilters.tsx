// ===== Routines list filters: search, project chips, Hide disabled =====
//
// One tight bar above "Your routines". The search box and the switch are native-semantics controls (a search input; the
// Toggle primitive's `role="switch"` button); the project chips are the Chip primitive as toggle buttons (`aria-pressed`).
// All filtering is client-side over the summary the page already has (`filterRoutines`, routinesView.ts).

import { useId } from "react";
import { Search } from "lucide-react";
import { Chip } from "./Chip";
import { Toggle } from "./Toggle";
import type { ProjectChip } from "./routinesView";

export function RoutinesFilters({
  query,
  onQuery,
  hideDisabled,
  onHideDisabled,
  chips,
  project,
  onProject,
}: {
  query: string;
  onQuery: (q: string) => void;
  hideDisabled: boolean;
  onHideDisabled: (on: boolean) => void;
  chips: ProjectChip[];
  /** The applied project filter (null = every project). */
  project: string | null;
  /** Fired with the clicked chip's project, or null when the active chip is clicked again. */
  onProject: (project: string | null) => void;
}) {
  const searchId = useId();
  const switchId = useId();
  return (
    <div role="search" className="manta-routines-filters mb-3 flex flex-wrap items-center gap-2">
      <label htmlFor={searchId} className="sr-only">
        Search routines or projects
      </label>
      <div className="relative min-h-7 self-stretch">
        <Search size={13} aria-hidden className="pointer-events-none absolute left-[10px] top-1/2 -translate-y-1/2 text-text-quiet" />
        <input
          id={searchId}
          type="search"
          name="routines-search"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder="Search routines or projects"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="search"
          className="h-full w-56 rounded-md border border-border bg-bg-soft pl-[30px] pr-2 text-meta text-text placeholder:text-text-quiet focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
        />
      </div>
      {chips.length > 0 && (
        <div role="group" aria-label="Filter by project" className="flex flex-wrap items-center gap-2">
          {chips.map((c) => {
            const on = c.project === project;
            return (
              <Chip key={c.project} on={on} pressed={on} onClick={() => onProject(on ? null : c.project)}>
                {c.project} ({c.count})
              </Chip>
            );
          })}
        </div>
      )}
      <div className="ml-auto flex items-center gap-2">
        <label htmlFor={switchId} className="cursor-pointer text-meta text-text-muted">
          Hide disabled
        </label>
        <Toggle id={switchId} checked={hideDisabled} onChange={onHideDisabled} ariaLabel="Hide disabled routines" />
      </div>
    </div>
  );
}
