// The Schedules list (UI build plan row 21; round 9 §2, mockup `#routines`): one card per project, a Project row and a Last-run row of filter chips, and per schedule the last run's state as the status
// logo, its name, its cadence in words with the next run, and the last outcome in one phrase. A row opens the schedule's page. "New schedule" opens Manta's conversation with "Every Monday at 9, " typed:
// creating a schedule goes through Manta, as today. Nothing is sent, and the control is not drawn where Manta's conversation can't be opened.
//
// The read is the routines summary the App already keeps (one subscription, also feeding the sidebar's failed count); this page only draws it and asks again on a Retry.

import { useState } from "react";
import type { RoutinesSummary } from "../../shared/routines";
import { nowMs } from "../clock";
import { openFailure } from "../shell/openProject";
import { WmNavButton } from "../shell/WmNarrow";
import { useStore } from "../store";
import { FilterRow } from "./FilterRow";
import { ReadState } from "./ReadState";
import { StatusLogo } from "./StatusLogo";
import { LAST_RUN_CHIPS, NEW_SCHEDULE_PROMPT, effectiveFilter, filterRows, groupByProject, projectChips, scheduleRows, type LastRunFilter, type ScheduleFilter } from "./schedulesView";
import { openMantaWith, useLeadSlug } from "./updateAgent";

export function SchedulesPage({ summary, error, reload, onOpen, onOpenMenu, menuOpen = false }: {
  summary: RoutinesSummary | null;
  error: string | null;
  reload: () => Promise<void>;
  onOpen: (id: string) => void;
  /** The narrow layout's ≡ (the sidebar is behind it): drawn in the top bar when given. */
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const leadSlug = useLeadSlug();
  const pushAppToast = useStore((s) => s.pushAppToast);
  const [filter, setFilter] = useState<ScheduleFilter>({ project: null, last: null });
  const [opening, setOpening] = useState(false);
  const canOpenManta = typeof window.api.agentsOpenChat === "function";

  const newSchedule = async () => {
    if (opening) return;
    setOpening(true);
    try {
      await openMantaWith(leadSlug, NEW_SCHEDULE_PROMPT);
    } catch (e) {
      pushAppToast({ tone: "error", message: openFailure("Manta", e) });
    } finally {
      setOpening(false);
    }
  };

  const rows = summary ? scheduleRows(summary, nowMs()) : [];
  const on = effectiveFilter(rows, filter);
  const shown = filterRows(rows, on);

  return (
    <div className="wm-screen wm-schedules" data-screen="wm-schedules">
      <div className="wm-top">
        <WmNavButton onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
        <b>Schedules</b>
        {canOpenManta && (
          <div className="wm-top-end">
            <button type="button" className="wm-btn" disabled={opening} aria-busy={opening || undefined} onClick={() => void newSchedule()}>
              New schedule
            </button>
          </div>
        )}
      </div>
      <div className="wm-scroll">
        <div className="wm-page">
          <h1>Schedules</h1>
          {summary == null ? (
            <ReadState loading={error == null} error={error} subject="schedules" onRetry={() => void reload()} />
          ) : (
            rows.length > 0 && (
              <>
                <div className="wm-fgroups" data-testid="wm-schedule-filters">
                  <FilterRow
                    label="Project"
                    chips={[{ value: "*", label: "All", on: on.project == null }, ...projectChips(rows).map((p) => ({ value: p, label: p, on: on.project === p }))]}
                    onPick={(v) => setFilter({ ...on, project: v === "*" ? null : v })}
                  />
                  <FilterRow
                    label="Last run"
                    chips={[{ value: "*", label: "All", on: on.last == null }, ...LAST_RUN_CHIPS.map((c) => ({ value: c.value, label: c.label, on: on.last === c.value }))]}
                    onPick={(v) => setFilter({ ...on, last: v === "*" ? null : (v as LastRunFilter) })}
                  />
                </div>
                <div className="wm-sched-list" data-testid="wm-schedule-list">
                  {shown.length === 0 ? (
                    <div className="wm-card">
                      <p className="wm-fnone">No schedules match these filters.</p>
                    </div>
                  ) : (
                    groupByProject(shown).map((g) => (
                      <section key={g.project} className="wm-card wm-dayc" aria-label={g.project} data-testid="wm-schedule-group">
                        <h2 className="wm-dayh">{g.project}</h2>
                        {g.rows.map((r) => (
                          <button key={r.id} type="button" className="wm-srow2" data-testid="wm-schedule-row" data-id={r.id} data-kind={r.kind} onClick={() => onOpen(r.id)}>
                            <StatusLogo state={r.logo} still />
                            <span className="wm-sr-main">
                              <b>{r.name}</b>
                              <small>{r.when}</small>
                            </span>
                            <span className="wm-sr-out" data-tone={r.paused || r.inChat ? undefined : r.kind === "fail" ? "bad" : r.kind === "rep" ? "rep" : undefined}>
                              {r.outcome}
                            </span>
                          </button>
                        ))}
                      </section>
                    ))
                  )}
                </div>
              </>
            )
          )}
        </div>
      </div>
    </div>
  );
}
