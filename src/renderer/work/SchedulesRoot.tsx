// The new shell's Schedules pages (UI build plan row 21): the list, or one schedule's page. Which one is `wmView` (App state), the same way `TeamRoot` is for Team. Today's Routines pane is not touched:
// with the switch off this file is not rendered.

import type { RoutinesSummary } from "../../shared/routines";
import type { WmView } from "../shell/wmView";
import { SchedulePage } from "./SchedulePage";
import { SchedulesPage } from "./SchedulesPage";

export function SchedulesRoot({ view, setView, summary, error, reload, onOpenMenu, menuOpen }: {
  view: Extract<NonNullable<WmView>, { page: "schedules" | "schedule" }>;
  setView: (v: WmView) => void;
  summary: RoutinesSummary | null;
  error: string | null;
  reload: () => Promise<void>;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  if (view.page === "schedule") {
    return <SchedulePage key={view.id} routineId={view.id} onBack={() => setView({ page: "schedules" })} onChanged={() => void reload()} onOpenMenu={onOpenMenu} menuOpen={menuOpen} />;
  }
  return <SchedulesPage summary={summary} error={error} reload={reload} onOpen={(id) => setView({ page: "schedule", id })} onOpenMenu={onOpenMenu} menuOpen={menuOpen} />;
}
