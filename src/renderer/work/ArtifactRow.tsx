// ArtifactRow — one thing an agent made for the person (UI build plan row 8; round 7 §3 and 7e, mockup `.arow`). A kind tile, the title (bold until it has been acted on), who made it
// on which model and when, one primary action in a fixed-width slot (Copy, Open, Download or Read), and Dismiss in its own slot, so the primaries of a list line up.
//
// The title is not a button yet: its Context panel is a later part of this build (P3), and a control with nothing behind it is not drawn (UI build plan §0 rule 2).
// A press ends visibly: the action's own outcome as a line under the row, or the sentence that says why not; the row stays bold until the action worked.

import { useState } from "react";
import type { ArtifactRow as Row } from "../../shared/workTypes";
import { errText } from "../agents/agentsView";
import { projectHue } from "../../shared/projectHue.mjs";
import { useTaskModelLabel } from "../taskModel";
import { nowMs } from "../clock";
import { ACTION_LABEL, KIND_LABEL, actOn, artifactSub, type Performed } from "./readyView";

const KIND_PATH: Record<Row["kind"], string> = {
  text: "M3 4h10M3 7h10M3 10h7M3 13h5",
  link: "M7 9a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.8.8M9 7a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l.8-.8",
  file: "M4 2h5l3 3v9H4zM9 2v3h3",
  report: "M3 2.5h10v11H3zM5.5 6h5M5.5 8.5h5M5.5 11h3",
};
const ACTION_PATH: Record<Row["action"], string> = {
  copy: "M5 5h8v8H5zM3 10.5V4a1 1 0 0 1 1-1h6.5",
  open: "M9 3h4v4M13 3 7.5 8.5M11.5 9.5V13H3V4.5h3.5",
  download: "M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13h10",
  read: "M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8zM8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
};

const Glyph = ({ d, size }: { d: string; size: number }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

export function ArtifactRow({ row, projectName, acted, onActed, onDismiss, onRead }: {
  row: Row;
  /** The project pill: where the list mixes projects (Home), left out inside a project. */
  projectName?: string | null;
  /** The row has been acted on (or dismissed) and is on its way out: not bold, no Dismiss. */
  acted: boolean;
  /** The action worked: the box has the row as seen. */
  onActed: (row: Row) => void;
  onDismiss: (row: Row) => Promise<void>;
  /** Read: the report to show (the box has marked the row seen). */
  onRead: (row: Row, read: { title: string; body: string }) => void;
}) {
  const model = useTaskModelLabel(row.model);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const unread = !acted;

  const run = async (go: () => Promise<Performed | void>) => {
    if (busy) return;
    setBusy(true);
    setNote("");
    setError("");
    try {
      const done = await go();
      if (done && "read" in done) onRead(row, done.read);
      else if (done) setNote(done.note);
      onActed(row);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`wm-arow${acted ? " wm-seen" : ""}`} data-testid="wm-artifact" data-id={row.id} data-unread={unread || undefined}>
      <span className="wm-akind" title={KIND_LABEL[row.kind]}>
        <Glyph d={KIND_PATH[row.kind]} size={16} />
      </span>
      <div className="wm-abody">
        <div className="wm-tline">
          {projectName && (
            <span className="wm-aproj" style={{ ["--pc" as string]: projectHue(row.project) }}>
              <i />
              {projectName}
            </span>
          )}
          <span className={`wm-atitle${unread ? " unread" : ""}`} title={row.title}>
            {row.title}
          </span>
        </div>
        <div className="wm-am">{artifactSub(row, model, nowMs())}</div>
        {row.kind === "text" && row.preview && <div className="wm-apv">{row.preview}</div>}
        <p className="wm-anote" role="status">
          {note}
        </p>
        {error && (
          <p className="wm-err" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="wm-aact">
        <button type="button" className={`wm-btn wm-abtn${unread ? " wm-btn-p" : ""}`} disabled={busy} onClick={() => void run(() => actOn(row))}>
          <Glyph d={ACTION_PATH[row.action]} size={14} />
          {ACTION_LABEL[row.action]}
        </button>
        {unread ? (
          <button type="button" className="wm-adis" disabled={busy} title="Dismiss: clear from Ready without opening" aria-label={`Dismiss ${row.title}`} onClick={() => void run(() => onDismiss(row))}>
            <Glyph d="M4 4l8 8M12 4l-8 8" size={14} />
          </button>
        ) : (
          <span className="wm-adis" aria-hidden="true" />
        )}
      </div>
    </div>
  );
}
