// The new shell's Schedules pages (UI build plan row 21): the list, one schedule's page, or one run's report (the schedule's page with a run selected). Which one is `wmView` (App state), the same way `TeamRoot` is for Team.
// Today's Routines pane is not touched: with the switch off this file is not rendered.

import type { RoutinesSummary } from "../../shared/routines";
import type { WmView } from "../shell/wmView";
import { RoutineReportPage } from "./RoutineReportPage";
import { RoutineSettingsPage } from "./RoutineSettingsPage";
import { SchedulePage } from "./SchedulePage";
import { SchedulesPage } from "./SchedulesPage";

type ScheduleView = Extract<NonNullable<WmView>, { page: "schedule" }>;

export function SchedulesRoot({ view, setView, summary, error, reload, onShowWhere, onOpenMenu, menuOpen }: {
  view: Extract<NonNullable<WmView>, { page: "schedules" | "schedule" }>;
  setView: (v: WmView) => void;
  summary: RoutinesSummary | null;
  error: string | null;
  reload: () => Promise<void>;
  /** Opens the conversation a message is in (App owns where that is); throws the sentence that says why not. */
  onShowWhere?: (project: string, from: { sessionId: string; messageId: string }) => Promise<void>;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  if (view.page === "schedule") {
    // the way back (where the person came from) travels with the page: moving between the schedule and its runs keeps it
    const at = (run?: string): ScheduleView => ({ page: "schedule", id: view.id, ...(run ? { run } : {}), ...(view.back ? { back: view.back } : {}) });
    // Change it…: the settings page of this routine, remembering the report it was opened from (its "← Report" goes back there)
    const settings = (): ScheduleView => ({ ...at(view.run), settings: true });
    if (view.settings) {
      return (
        <RoutineSettingsPage
          key={view.id}
          routineId={view.id}
          backLabel={view.run ? "Report" : "Routine"}
          onBack={() => setView(at(view.run))}
          onOpenSchedules={() => setView({ page: "schedules" })}
          onOpenSchedule={() => setView(at())}
          onDeleted={() => setView({ page: "schedules" })}
          onChanged={() => void reload()}
          onOpenMenu={onOpenMenu}
          menuOpen={menuOpen}
        />
      );
    }
    if (view.run) {
      return (
        <RoutineReportPage
          key={view.run}
          runId={view.run}
          backLabel={view.back?.label}
          onBackTo={() => view.back && setView(view.back.view)}
          onOpenSchedules={() => setView({ page: "schedules" })}
          onOpenSchedule={() => setView(at())}
          onOpenSettings={() => setView(settings())}
          onOpenRun={(run) => setView(at(run))}
          onOpenSession={(t) => setView({ page: "project", slug: t.slug, tab: "sessions", session: { kind: "agent", key: t.key, run: { sessionId: t.sessionId, title: t.title, back: { label: t.title, view } } } })}
          onShowWhere={onShowWhere}
          onChanged={() => void reload()}
          onOpenMenu={onOpenMenu}
          menuOpen={menuOpen}
        />
      );
    }
    return <SchedulePage key={view.id} routineId={view.id} onBack={() => setView({ page: "schedules" })} onOpenRun={(run) => setView(at(run))} onOpenSettings={() => setView(settings())} onChanged={() => void reload()} onOpenMenu={onOpenMenu} menuOpen={menuOpen} />;
  }
  return <SchedulesPage summary={summary} error={error} reload={reload} onOpen={(id, run) => setView({ page: "schedule", id, ...(run ? { run } : {}) })} onOpenMenu={onOpenMenu} menuOpen={menuOpen} />;
}
