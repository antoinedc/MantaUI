// One schedule's page (UI build plan row 21; round 9 §2, mockup `#schedule`): its name, a line saying when it runs, for which project and what it tells you; the Active switch, **Change it…** (the routine's
// settings page) and **Run now**; the runs newest first, each with its outcome and what it found; and a reminder of what a run can produce.
//
// The read is `routines:get`, asked again on the box's `routines.updated` hint (no polling). A schedule that runs inside a chat has no switch of its own and no Run now (its page shows its frozen history).
// The three controls are `ScheduleControls` (shared with the run's report page; Change it… opens the routine's settings page). A run row opens that run's report: the same page with the run selected (`RoutineReportPage`).

import { useCallback, useEffect, useState } from "react";
import type { RoutineDetail } from "../../shared/routines";
import { nowMs } from "../clock";
import { projectLabel } from "../routinesView";
import { errMessage, useAlive, useRoutinesRefetch } from "../routinesData";
import { WmNavButton } from "../shell/WmNarrow";
import { ReadState } from "./ReadState";
import { ScheduleControls } from "./ScheduleControls";
import { StatusLogo } from "./StatusLogo";
import { cadenceWords, nextRunRow, runRows, tellsYou } from "./schedulesView";

const CAN_PRODUCE: ReadonlyArray<[string, string]> = [
  ["A report", "Becomes a Report artifact of its project: shows in Ready for you and Artifacts, one ping."],
  ["A question", "Goes to Needs you like any decision, one ping."],
  ["Nothing to report", "Only listed here. No ping, no badge."],
  ["A failure", "Red on its row and the sidebar count, a ping if nothing picks it up within 10 minutes."],
];

export function SchedulePage({ routineId, onBack, onOpenRun, onOpenSettings, onChanged, onOpenMenu, menuOpen = false }: {
  routineId: string;
  onBack: () => void;
  /** Change it…: this schedule's settings page. */
  onOpenSettings: () => void;
  /** A run row: open that run's report. */
  onOpenRun: (runId: string) => void;
  /** Something the list and the sidebar's count should pick up. */
  onChanged: () => void;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const alive = useAlive();
  const [detail, setDetail] = useState<RoutineDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await window.api.routinesGet(routineId);
      if (!alive.current || !d) return;
      setDetail(d);
      setError(null);
    } catch (e) {
      if (alive.current) setError(errMessage(e));
    }
  }, [routineId, alive]);
  useEffect(() => {
    setDetail(null);
    void load();
  }, [load]);
  useRoutinesRefetch(() => void load(), null);

  const top = (name: string | null) => (
    <div className="wm-top">
      <WmNavButton onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
      <nav aria-label="Breadcrumbs" className="wm-crumbs" data-testid="wm-schedule-crumbs">
        <button type="button" className="wm-link wm-crumb" onClick={onBack}>
          Schedules
        </button>
        {name != null && (
          <>
            <span aria-hidden="true">/</span>
            <b aria-current="page">{name}</b>
          </>
        )}
      </nav>
    </div>
  );

  if (!detail) {
    return (
      <div className="wm-screen wm-schedule" data-screen="wm-schedule">
        {top(null)}
        <div className="wm-page">
          <ReadState loading={error == null} error={error} subject="this schedule" onRetry={() => void load()} />
        </div>
      </div>
    );
  }

  const { routine, runs, hasMore } = detail;
  const inChat = routine.destination.type === "session";
  const now = nowMs();
  const next = nextRunRow(routine, now);

  return (
    <div className="wm-screen wm-schedule" data-screen="wm-schedule">
      {top(routine.name)}
      <div className="wm-page">
        <h1 className="wm-sched-h1">{routine.name}</h1>
        <p className="wm-lede wm-small">
          {inChat ? "Runs inside a chat" : cadenceWords(routine.cron)} · {projectLabel(routine)} · {tellsYou(routine.notify)}
        </p>
        <div className="wm-btns wm-sched-btns">
          <ScheduleControls routine={routine} reload={load} onChanged={onChanged} onOpenSettings={onOpenSettings} />
        </div>

        <section className="wm-sec" aria-labelledby="wm-sched-runs-h">
          <h2 id="wm-sched-runs-h">Runs</h2>
          <div className="wm-card" data-testid="wm-schedule-runs">
            {runRows(runs, now).map((r) => (
              <button key={r.id} type="button" className="wm-run-row" data-testid="wm-schedule-run" data-kind={r.kind} onClick={() => onOpenRun(r.id)}>
                <div>
                  <StatusLogo state={r.logo} still />
                  <span className="wm-run-when">
                    {r.when} · <b className={r.kind === "fail" ? "wm-bad" : undefined}>{r.label}</b>
                    {r.manual && <span className="wm-muted"> · you pressed Run now</span>}
                  </span>
                  {r.detail && <small>{r.detail}</small>}
                </div>
              </button>
            ))}
            {runs.length === 0 && (
              <div className="wm-srow">
                <div>No runs yet.</div>
              </div>
            )}
            {next && (
              <div className="wm-srow" data-testid="wm-schedule-next">
                <div>
                  <StatusLogo state="queued" still />
                  <span className="wm-run-when">{next.when} · next run</span>
                </div>
              </div>
            )}
          </div>
          {hasMore && <p className="wm-fnote">Showing the latest {runs.length} runs.</p>}
        </section>

        <section className="wm-sec" aria-labelledby="wm-sched-can-h">
          <h2 id="wm-sched-can-h">What a run can produce</h2>
          <div className="wm-card">
            {CAN_PRODUCE.map(([what, how]) => (
              <div key={what} className="wm-srow">
                <div>
                  <b>{what}</b>
                  <small>{how}</small>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
