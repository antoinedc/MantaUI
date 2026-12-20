// What the task panel and the job panel draw the same way: a list of rows (the history, a job's steps) and the "Open session" button.

import { StatusLogo } from "./StatusLogo";
import type { HistoryView } from "./taskPanelView";

/** One line per row: its logo, the label (primary), who did it and on what under it, and the time at the right (a row with none draws none). */
export function PanelRows({ rows }: { rows: HistoryView[] }) {
  return (
    <ol className="wm-act wm-act-panel">
      {rows.map((h, i, all) => (
        <li key={h.key} className={`wm-row${i === 0 ? " first" : ""}${i === all.length - 1 ? " last" : ""}`}>
          <span />
          <span className="wm-rl">
            <span className="wm-dotbg">
              <StatusLogo state={h.logo} />
            </span>
          </span>
          <div className="wm-b wm-b-still">
            <span className="wm-hl">
              <span className="wm-t wm-clamp" title={h.label}>
                {h.label}
              </span>
              {(h.agent || h.model) && (
                <span className="wm-hw">
                  {h.agent && <span className="wm-ha">{h.agent}</span>}
                  {h.model && <span className="wm-hm">{h.model}</span>}
                </span>
              )}
            </span>
            {h.time && <span className="wm-r">{h.time}</span>}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** "Open Dev’s session", with a line under it saying whose transcript it is. */
export function OpenSessionButton({ agent, live, disabled, busy, onClick }: { agent: string | null | undefined; live: boolean; disabled: boolean; busy: boolean; onClick: () => void }) {
  return (
    <button type="button" className="wm-btn" disabled={disabled} aria-busy={busy || undefined} onClick={onClick}>
      {`Open ${agent ?? "the agent"}’s session`}
      <small>{live ? "The agent’s own transcript for this step, live." : "The transcript of the run that did it, read-only."}</small>
    </button>
  );
}
