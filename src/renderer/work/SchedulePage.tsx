// One schedule's page (UI build plan row 21; round 9 §2, mockup `#schedule`): its name, a line saying when it runs, for which project and what it tells you; the Active switch, **Change it…** (Manta's
// conversation with "Change the schedule “…” to " typed, nothing sent) and **Run now**; the runs newest first, each with its outcome and what it found; and a reminder of what a run can produce.
//
// The read is `routines:get`, asked again on the box's `routines.updated` hint (no polling). A schedule that runs inside a chat has no switch of its own and no Run now (its page shows its frozen history).
// Every press says what came of it: the switch shows the box's answer, Run now says "Queued" or "Already waiting in line", a failure is a toast with the reason.

import { useCallback, useEffect, useState } from "react";
import type { RoutineDetail } from "../../shared/routines";
import { nowMs } from "../clock";
import { projectLabel } from "../routinesView";
import { errMessage, runAction, useAlive, useRoutinesRefetch } from "../routinesData";
import { openFailure } from "../shell/openProject";
import { WmMenuButton } from "../shell/WmNarrow";
import { useStore } from "../store";
import { ReadState } from "./ReadState";
import { StatusLogo } from "./StatusLogo";
import { cadenceWords, changePrompt, nextRunRow, runRows, tellsYou } from "./schedulesView";
import { openMantaWith, useLeadSlug } from "./updateAgent";

const CAN_PRODUCE: ReadonlyArray<[string, string]> = [
  ["A report", "Becomes a Report artifact of its project: shows in Ready for you and Artifacts, one ping."],
  ["A question", "Goes to Needs you like any decision, one ping."],
  ["Nothing to report", "Only listed here. No ping, no badge."],
  ["A failure", "Red on its row and the sidebar count, a ping if nothing picks it up within 10 minutes."],
];

export function SchedulePage({ routineId, onBack, onChanged, onOpenMenu, menuOpen = false }: {
  routineId: string;
  onBack: () => void;
  /** Something the list and the sidebar's count should pick up. */
  onChanged: () => void;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const alive = useAlive();
  const leadSlug = useLeadSlug();
  const pushAppToast = useStore((s) => s.pushAppToast);
  const [detail, setDetail] = useState<RoutineDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"active" | "run" | "change" | null>(null);
  const [runNote, setRunNote] = useState<string | null>(null);
  const canOpenManta = typeof window.api.agentsOpenChat === "function";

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
      {onOpenMenu && <WmMenuButton open={menuOpen} onOpen={onOpenMenu} />}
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

  const setActive = async (enabled: boolean) => {
    setBusy("active");
    const r = await runAction(`${enabled ? "switch on" : "switch off"} ${routine.name}`, () => window.api.routinesUpdate(routine.id, { enabled }));
    if (alive.current) setBusy(null);
    if (r) {
      onChanged();
      await load();
    }
  };
  const runNow = async () => {
    setBusy("run");
    setRunNote(null);
    const r = await runAction("start the run", () => window.api.routinesRunNow(routine.id));
    if (!alive.current) return;
    setBusy(null);
    if (!r) return;
    setRunNote(r.alreadyQueued ? "Already waiting in line" : "Queued: runs now");
    onChanged();
    await load();
  };
  const change = async () => {
    setBusy("change");
    try {
      await openMantaWith(leadSlug, changePrompt(routine.name));
    } catch (e) {
      pushAppToast({ tone: "error", message: openFailure("Manta", e) });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  return (
    <div className="wm-screen wm-schedule" data-screen="wm-schedule">
      {top(routine.name)}
      <div className="wm-page">
        <h1 className="wm-sched-h1">{routine.name}</h1>
        <p className="wm-lede wm-small">
          {inChat ? "Runs inside a chat" : cadenceWords(routine.cron)} · {projectLabel(routine)} · {tellsYou(routine.notify)}
        </p>
        <div className="wm-btns wm-sched-btns">
          {!inChat && (
            <label className="wm-switch">
              <input type="checkbox" role="switch" checked={routine.enabled} disabled={busy === "active"} onChange={(e) => void setActive(e.target.checked)} />
              Active
            </label>
          )}
          {canOpenManta && (
            <button type="button" className="wm-btn" disabled={busy === "change"} onClick={() => void change()}>
              Change it…
            </button>
          )}
          {!inChat && (
            <button type="button" className="wm-btn wm-btn-ghost" disabled={busy === "run"} onClick={() => void runNow()}>
              Run now
            </button>
          )}
          <span className="wm-small wm-muted" role="status">
            {runNote}
          </span>
        </div>

        <section className="wm-sec" aria-labelledby="wm-sched-runs-h">
          <h2 id="wm-sched-runs-h">Runs</h2>
          <div className="wm-card" data-testid="wm-schedule-runs">
            {runRows(runs, now).map((r) => (
              <div key={r.id} className="wm-srow" data-testid="wm-schedule-run" data-kind={r.kind}>
                <div>
                  <StatusLogo state={r.logo} still />
                  <span className="wm-run-when">
                    {r.when} · <b className={r.kind === "fail" ? "wm-bad" : undefined}>{r.label}</b>
                    {r.manual && <span className="wm-muted"> · you pressed Run now</span>}
                  </span>
                  {r.detail && <small>{r.detail}</small>}
                </div>
              </div>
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
