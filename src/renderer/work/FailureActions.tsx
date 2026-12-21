// What the person can do about a failed task, drawn next to its one-line reason (Earlier and Show-all rows, the task panel): Run again, Reconnect (a lost login only) and Drop. The box says which of
// them apply (`actions`: only for a failure that still stands, `run-again` only where it can start the task again); Reconnect is a client link, offered for exactly the logins `isLostLogin` names.
//
//   Run again   `work:run-again`: the box queues the task's run again; the failure clears once the new run exists (the hint refreshes the screen, which then draws no actions)
//   Reconnect   opens Settings → Accounts at the provider's own login (nothing else to do on the box); from the task panel it closes the panel first (a modal dialog would sit over Settings)
//   Drop        asks first (a native modal `<dialog>`, Cancel focused), then `work:drop`: the box closes the task as dropped with the note "Dropped after a failed run"
//
// Every outcome is said: a refusal is the box's own sentence under the buttons; a success is a toast. Nothing here fires and forgets.

import { useState } from "react";
import { isLostLogin } from "../../shared/workWords.mjs";
import type { FailureAction } from "../../shared/workTypes";
import type { SeatProviderId } from "../../shared/types";
import { openAccountsSettings } from "../accountsData";
import { errText } from "../agents/agentsView";
import { useStore } from "../store";
import { ConfirmDialog } from "./ConfirmDialog";

/** The login to fix for a model: the seat provider that serves it (Settings → Accounts opens on it); none for a model the seats don't cover (Settings opens on its own). */
export const seatProviderOf = (model?: string | null): SeatProviderId | undefined => (model?.startsWith("anthropic/") ? "claude" : model?.startsWith("openai/") ? "codex" : undefined);

export function FailureActions({ project, item, number, title, actions, endReason, model, beforeReconnect }: {
  /** The project's slug when the screen knows it (the id alone names the task). */
  project?: string;
  /** The task's id (`itm_…`). */
  item: string;
  number: number | null;
  title: string;
  actions: FailureAction[];
  /** The box's raw reason: a lost login adds Reconnect. */
  endReason?: string | null;
  model?: string | null;
  /** Called before Settings opens (the task panel closes itself: a modal dialog would be over it). */
  beforeReconnect?: () => void;
}) {
  const [busy, setBusy] = useState<"run" | "drop" | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const name = number != null ? `#${number}` : "The task";
  const toast = (message: string) => useStore.getState().pushAppToast({ message });

  const runAgain = async () => {
    if (busy) return;
    setBusy("run");
    setError(null);
    try {
      await window.api.workRunAgain({ item, ...(project ? { project } : {}) });
      setDone(true);
      toast(`${name} is queued to run again.`);
    } catch (e) {
      setError(errText(e, "Couldn’t run it again."));
    } finally {
      setBusy(null);
    }
  };

  const drop = async () => {
    setBusy("drop");
    setError(null);
    try {
      await window.api.workDrop({ item, ...(project ? { project } : {}) });
      setDone(true);
      toast(`${name} was dropped.`);
    } catch (e) {
      setError(errText(e, "Couldn’t drop it."));
    } finally {
      setBusy(null);
    }
  };

  const reconnect = () => {
    beforeReconnect?.();
    openAccountsSettings(seatProviderOf(model));
  };

  const lost = isLostLogin(endReason);
  const canRun = actions.includes("run-again");
  const canDrop = actions.includes("drop");
  if (!canRun && !canDrop) return null;
  const off = busy != null || done;
  return (
    <div className="wm-fail" data-testid="wm-failure-actions">
      <div className="wm-fail-btns">
        {lost && (
          <button type="button" className="wm-btn" onClick={reconnect}>
            Reconnect
          </button>
        )}
        {canRun && (
          <button type="button" className="wm-btn" disabled={off} aria-busy={busy === "run" || undefined} onClick={() => void runAgain()}>
            Run again
          </button>
        )}
        {canDrop && (
          <button type="button" className="wm-btn wm-btn-del" disabled={off} aria-busy={busy === "drop" || undefined} onClick={() => setConfirming(true)}>
            Drop
          </button>
        )}
      </div>
      {error && (
        <p className="wm-err" role="alert">
          {error}
        </p>
      )}
      <ConfirmDialog
        open={confirming}
        title={`Drop ${name}?`}
        safeLabel="Cancel"
        actLabel="Drop task"
        danger
        onResult={(act) => {
          setConfirming(false);
          if (act) void drop();
        }}
      >
        <p>
          {title ? `“${title}” ` : ""}closes as dropped, with the note “Dropped after a failed run”.
        </p>
      </ConfirmDialog>
    </div>
  );
}
