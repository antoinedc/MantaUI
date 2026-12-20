// The three controls of a schedule, on its page and on a run's report page (they are one set, not two): the Active switch (Pause / Resume), Change it… (Manta's conversation with the words typed,
// nothing sent) and Run now. Every press says what came of it: the switch shows the box's answer, Run now says "Queued" or "Already waiting in line", a failure is a toast with the reason.
// A schedule that runs inside a chat has no switch of its own and no Run now.

import { useState } from "react";
import type { Routine } from "../../shared/routines";
import { runAction, useAlive } from "../routinesData";
import { openFailure } from "../shell/openProject";
import { useStore } from "../store";
import { changePrompt } from "./schedulesView";
import { openMantaWith, useLeadSlug } from "./updateAgent";

export function ScheduleControls({ routine, reload, onChanged }: {
  routine: Routine;
  /** Read the page's data again (the box's answer to what was pressed). */
  reload: () => Promise<void>;
  /** Something the list and the sidebar's count should pick up. */
  onChanged: () => void;
}) {
  const alive = useAlive();
  const leadSlug = useLeadSlug();
  const pushAppToast = useStore((s) => s.pushAppToast);
  const [busy, setBusy] = useState<"active" | "run" | "change" | null>(null);
  const [runNote, setRunNote] = useState<string | null>(null);
  const canOpenManta = typeof window.api.agentsOpenChat === "function";
  const inChat = routine.destination.type === "session";

  const setActive = async (enabled: boolean) => {
    setBusy("active");
    const r = await runAction(`${enabled ? "switch on" : "switch off"} ${routine.name}`, () => window.api.routinesUpdate(routine.id, { enabled }));
    if (alive.current) setBusy(null);
    if (r) {
      onChanged();
      await reload();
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
    await reload();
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
    <>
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
    </>
  );
}
