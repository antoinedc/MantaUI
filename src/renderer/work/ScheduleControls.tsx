// The three controls of a schedule, on its page and on a run's report page (they are one set, not two): the Active switch (Pause / Resume), Change it… (the routine's settings page) and Run now. Every press says what
// came of it: the switch shows the box's answer, Run now says "Queued" or "Already waiting in line", a failure is a toast with the reason. A schedule that runs inside a chat has no switch of its own and no Run now.
// The switch's own press is `useActiveSwitch`, which the settings page's Status row uses too.

import { useState } from "react";
import type { Routine } from "../../shared/routines";
import { runAction, useAlive } from "../routinesData";

/** The Active switch's press: the box is asked at once, a refusal is a toast with the reason (the switch stays as it was), and the page reads again to show what the box says. */
export function useActiveSwitch(routine: Pick<Routine, "id" | "name">, reload: () => Promise<void>, onChanged: () => void): { busy: boolean; setActive: (enabled: boolean) => Promise<void> } {
  const alive = useAlive();
  const [busy, setBusy] = useState(false);
  const setActive = async (enabled: boolean) => {
    setBusy(true);
    const r = await runAction(`${enabled ? "switch on" : "switch off"} ${routine.name}`, () => window.api.routinesUpdate(routine.id, { enabled }));
    if (alive.current) setBusy(false);
    if (r) {
      onChanged();
      await reload();
    }
  };
  return { busy, setActive };
}

export function ScheduleControls({ routine, reload, onChanged, onOpenSettings }: {
  routine: Routine;
  /** Read the page's data again (the box's answer to what was pressed). */
  reload: () => Promise<void>;
  /** Something the list and the sidebar's count should pick up. */
  onChanged: () => void;
  /** Change it…: this routine's settings page. */
  onOpenSettings: () => void;
}) {
  const alive = useAlive();
  const active = useActiveSwitch(routine, reload, onChanged);
  const [busy, setBusy] = useState<"run" | null>(null);
  const [runNote, setRunNote] = useState<string | null>(null);
  const inChat = routine.destination.type === "session";

  const runNow = async () => {
    setBusy("run");
    setRunNote(null);
    const r = await runAction("start the run", () => window.api.routinesRunNow(routine.id));
    if (!alive.current) return;
    setBusy(null);
    if (!r) return;
    setRunNote(r.alreadyQueued ? "Already waiting in line" : "Queued: runs now");
    onChanged();
    await reload();
  };

  return (
    <>
      {!inChat && (
        <label className="wm-switch">
          <input type="checkbox" role="switch" checked={routine.enabled} disabled={active.busy} onChange={(e) => void active.setActive(e.target.checked)} />
          Active
        </label>
      )}
      <button type="button" className="wm-btn" onClick={onOpenSettings}>
        Change it…
      </button>
      {!inChat && (
        <button type="button" className="wm-btn wm-btn-ghost" disabled={busy === "run"} onClick={() => void runNow()}>
          Run now
        </button>
      )}
      <span className="wm-small wm-muted" role="status">
        {runNote}
      </span>
    </>
  );
}
